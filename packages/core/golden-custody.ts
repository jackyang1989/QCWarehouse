import { createHash } from "node:crypto";
import { z } from "zod";
import { pool, type DB } from "../db";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { audit, guard, isDemo, lock, one, organization, Problem, role, uuid, type Actor } from "./common";
import {
  assertBenchmarkCallableForMatching,
  createSupersededBenchmarkVersion,
  type GoldenBenchmarkContract,
} from "./golden-sample-contract";
import { requireFacilities } from "./facility-scope";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
import { assertItemNotFrozen, assertItemsOutsideQuarantine, customerItemHandlingHoldSql } from "./storage";
import {
  createSecondaryBillingStatement,
  issueGoldenCustodyReceivableObligation,
} from "./unified-receivables";

export const GOLDEN_CUSTODY_TERMS = [30, 90, 180, 365] as const;
export type GoldenCustodyTermDays = (typeof GOLDEN_CUSTODY_TERMS)[number];

export const GOLDEN_SIZE_TIERS = ["standard", "large"] as const;
export type GoldenSizeTier = (typeof GOLDEN_SIZE_TIERS)[number];

export const goldenTermRatesSchema = z.object({
  standard: z.object({
    "30": z.number().int().min(0).max(50_000_000),
    "90": z.number().int().min(0).max(50_000_000),
    "180": z.number().int().min(0).max(50_000_000),
    "365": z.number().int().min(0).max(50_000_000),
  }),
  large: z.object({
    "30": z.number().int().min(0).max(50_000_000),
    "90": z.number().int().min(0).max(50_000_000),
    "180": z.number().int().min(0).max(50_000_000),
    "365": z.number().int().min(0).max(50_000_000),
  }),
});

export const goldenReminderScheduleSchema = z.object({
  before_expiry_days: z.array(z.number().int().min(1).max(90)).min(1).max(10).default([14, 7, 3, 1]),
  after_expiry_days: z.array(z.number().int().min(1).max(180)).min(1).max(10).default([1, 7, 15, 30, 60]),
});

export const saveGoldenPolicyDraftSchema = z.object({
  policy_code: z.string().trim().min(3).max(40).regex(/^[A-Z0-9_-]+$/).default("GOLDEN-DEFAULT"),
  currency: z.enum(["USD", "CNY"]).default("USD"),
  timezone: z.string().trim().min(3).max(64).default("Asia/Shanghai"),
  archival_fee_standard_cents: z.number().int().min(0).max(50_000_000).default(1500),
  archival_fee_large_cents: z.number().int().min(0).max(50_000_000).default(2000),
  include_first_30d_in_archival_fee: z.boolean().default(false),
  auto_renew_allowed: z.boolean().optional().default(false),
  term_rates: goldenTermRatesSchema.optional(),
  reminder_schedule: goldenReminderScheduleSchema.optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const publishGoldenPolicySchema = z.object({
  notes: z.string().trim().max(500).optional(),
});

export const selectGoldenContractSchema = z.object({
  term_days: z.union([z.literal(30), z.literal(90), z.literal(180), z.literal(365)]),
  size_tier: z.enum(GOLDEN_SIZE_TIERS).optional(),
  contract_kind: z.enum(["initial", "renewal"]).optional(),
  auto_renew: z.boolean().optional().default(false),
  note: z.string().trim().max(400).optional(),
  expected_policy_version: z.string().min(1).max(100).optional(),
  expected_total_fee_cents: z.number().int().nonnegative().optional(),
  expected_pending_contract_id: z.uuid().nullable().optional(),
});

export const freezeGoldenBenchmarkSchema = z.object({
  condition_status: z.enum(["aging", "damaged", "contaminated", "under_review"]).default("damaged"),
  reason: z.string().trim().min(3).max(500),
  evidence_media_id: z.string().uuid().optional(),
});

export const unfreezeGoldenBenchmarkSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const replaceGoldenBenchmarkSchema = z.object({
  new_item_id: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
  measurement_snapshot: z.record(z.string(), z.unknown()).optional(),
  note: z.string().trim().max(500).optional(),
});

export const retireGoldenBenchmarkSchema = z.object({
  reason: z.string().trim().min(3).max(500).default("Customer or staff retired Golden Sample benchmark."),
});

export const retrieveGoldenBenchmarkSchema = z.object({
  disposition_mode: z.enum(["ship_to_forwarder", "return_to_seller"]).default("ship_to_forwarder"),
  reason: z.string().trim().min(3).max(500).default("Customer requested physical retrieval of Golden Sample."),
});

const DEFAULT_TERM_RATES = {
  standard: { "30": 500, "90": 1500, "180": 3000, "365": 6000 },
  large: { "30": 1000, "90": 3000, "180": 6000, "365": 12000 },
};
const DEFAULT_REMINDER_SCHEDULE = {
  before_expiry_days: [14, 7, 3, 1],
  after_expiry_days: [1, 7, 15, 30, 60],
};

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function isUuidString(val: unknown): val is string {
  return typeof val === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

function toContract(row: Record<string, any>): GoldenBenchmarkContract {
  return {
    benchmarkId: String(row.id),
    version: Number(row.version),
    orgId: String(row.org_id),
    itemId: String(row.item_id),
    categorySlug: String(row.category_slug),
    proposedBy: String(row.proposed_by),
    qaApprovedBy: row.qa_approved_by ? String(row.qa_approved_by) : null,
    state: row.state,
    custodyContractId: row.custody_contract_id ? String(row.custody_contract_id) : null,
    custodyReceivableSettled: Boolean(row.custody_receivable_settled),
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    frozenReason: row.frozen_reason ? String(row.frozen_reason) : null,
    reservedCallsCount: row.active_callout_task_id ? 1 : 0,
    archivedMeasurementSpecHash: String(row.archived_measurement_spec_hash),
    parentOrderClosed: false,
  };
}

// Use the same provenance for the admin and warehouse queues and the locked mutation.
// Legacy entries without a recorded site must have a provable vault, item or package site.
export const goldenItemSiteSql = `COALESCE(
  (SELECT warehouse_id FROM storage_locations WHERE id = w.location_id),
  (SELECT COALESCE(pkg.warehouse_id, at_pkg.warehouse_id)
   FROM packages pkg LEFT JOIN storage_locations at_pkg ON at_pkg.id = pkg.location_id WHERE pkg.id = w.package_id))`;
export const goldenBenchmarkSiteSql = `COALESCE(b.warehouse_id,
  (SELECT warehouse_id FROM storage_locations WHERE id = b.vault_location_id),
  ${goldenItemSiteSql})`;

export async function resolveBenchmarkWarehouseId(db: DB, benchmark: Record<string, any>): Promise<string | null> {
  if (benchmark.warehouse_id) return String(benchmark.warehouse_id);
  const { rows } = await db.query<{ warehouse_id: string | null }>(
    `SELECT ${goldenBenchmarkSiteSql} AS warehouse_id FROM golden_sample_benchmarks b
     JOIN warehouse_items w ON w.id = b.item_id WHERE b.id = $1`,
    [benchmark.id],
  );
  return rows[0]?.warehouse_id ?? null;
}

/**
 * Keeps legacy `reference_samples` strictly synchronized with canonical `golden_sample_benchmarks`
 * without ever fabricating paid `active` or future `expires_at` before settlement (§08/§64.5/228A).
 */
export async function syncReferenceSampleFromBenchmark(
  db: DB,
  benchmarkIdOrRow: string | Record<string, any>,
): Promise<string | null> {
  const b =
    typeof benchmarkIdOrRow === "string"
      ? (await db.query<Record<string, any>>(`SELECT * FROM golden_sample_benchmarks WHERE id = $1`, [benchmarkIdOrRow])).rows[0]
      : benchmarkIdOrRow;
  if (!b) return null;

  const vaultCode = b.vault_location_id
    ? (await db.query<{ code: string }>(`SELECT code FROM storage_locations WHERE id = $1`, [b.vault_location_id])).rows[0]?.code ?? null
    : null;

  const mappedState =
    b.state === "active"
      ? "active"
      : b.state === "sealed" || b.state === "contract_pending_payment" || b.state === "qa_approved"
        ? "pending_safe_storage"
        : String(b.state);
  const effectiveExpiresAt =
    b.state === "active" && b.expires_at
      ? new Date(b.expires_at).toISOString()
      : b.expires_at && b.state === "expired"
        ? new Date(b.expires_at).toISOString()
        : new Date(0).toISOString();
  const contractUuid = isUuidString(b.custody_contract_id) ? b.custody_contract_id : null;
  const authSnapshot = {
    source: "golden_sample_benchmarks",
    benchmark_id: String(b.id),
    benchmark_code: String(b.benchmark_code),
    version: Number(b.version),
    size_tier: String(b.size_tier ?? "standard"),
    seal_code: b.seal_code ?? null,
    sealed_at: b.sealed_at ? new Date(b.sealed_at).toISOString() : null,
    safe_location_id: b.vault_location_id ?? null,
    safe_location_code: vaultCode,
  };

  let existingId: string | null = b.reference_sample_id ? String(b.reference_sample_id) : null;
  if (!existingId) {
    const bySnapshot = (
      await db.query<{ id: string }>(
        `SELECT id FROM reference_samples WHERE item_id = $1 AND authorization_snapshot->>'benchmark_id' = $2 LIMIT 1`,
        [b.item_id, String(b.id)],
      )
    ).rows[0];
    existingId = bySnapshot?.id ?? null;
  }

  if (existingId) {
    await db.query(
      `UPDATE reference_samples
       SET state = $2,
           benchmark_state = $3,
           expires_at = $4::timestamptz,
           category_slug = $5,
           qa_approved_by = $6,
           custody_contract_id = $7,
           custody_receivable_settled = $8,
           frozen_reason = $9,
           archived_measurement_spec_hash = $10,
           authorization_snapshot = COALESCE(authorization_snapshot, '{}'::jsonb) || $11::jsonb
       WHERE id = $1`,
      [
        existingId,
        mappedState,
        b.state,
        effectiveExpiresAt,
        b.category_slug,
        b.qa_approved_by ?? null,
        contractUuid,
        Boolean(b.custody_receivable_settled),
        b.frozen_reason ?? null,
        b.archived_measurement_spec_hash,
        JSON.stringify(authSnapshot),
      ],
    );
  } else {
    const revRow = (
      await db.query<{ next_rev: number }>(
        `SELECT COALESCE(MAX(revision), 0)::int + 1 AS next_rev FROM reference_samples WHERE item_id = $1`,
        [b.item_id],
      )
    ).rows[0];
    const refId = uuid();
    await db.query(
      `INSERT INTO reference_samples (
         id, item_id, org_id, revision, authorization_snapshot, condition_note,
         expires_at, state, benchmark_state, category_slug, qa_approved_by,
         custody_contract_id, custody_receivable_settled, frozen_reason, archived_measurement_spec_hash
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::timestamptz,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        refId,
        b.item_id,
        b.org_id,
        Number(revRow?.next_rev ?? 1),
        JSON.stringify(authSnapshot),
        b.frozen_reason ?? null,
        effectiveExpiresAt,
        mappedState,
        b.state,
        b.category_slug,
        b.qa_approved_by ?? null,
        contractUuid,
        Boolean(b.custody_receivable_settled),
        b.frozen_reason ?? null,
        b.archived_measurement_spec_hash,
      ],
    );
    existingId = refId;
  }

  if (b.reference_sample_id !== existingId) {
    await db.query(
      `UPDATE golden_sample_benchmarks SET reference_sample_id = $2 WHERE id = $1 AND reference_sample_id IS DISTINCT FROM $2`,
      [b.id, existingId],
    );
  }
  return existingId;
}

/**
 * Cancels any live ordinary storage clock on an item when independent Golden Sample custody activates
 * so ordinary warehouse billing NEVER overlaps with Golden Sample contract custody (§64.5).
 */
export async function stopLiveOrdinaryStorageClocksForGoldenSample(
  db: DB,
  itemId: string,
  orgId: string,
  actorId: string | null,
  reason = "converted_to_golden_sample_custody",
) {
  const clocks = (
    await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM storage_custody_clocks
       WHERE warehouse_item_id = $1 AND status NOT IN ('dispatched_stopped', 'cancelled_stopped')
       FOR UPDATE`,
      [itemId],
    )
  ).rows;
  for (const clk of clocks) {
    await db.query(
      `UPDATE storage_billing_segments
       SET effective_to = GREATEST(effective_from, now())
       WHERE clock_id = $1 AND effective_to IS NULL`,
      [clk.id],
    );
    await db.query(
      `UPDATE storage_custody_clocks
       SET status = 'cancelled_stopped',
           paused_started_at = NULL,
           paused_responsibility = NULL,
           stopped_at = now(),
           stop_reason = $2,
           updated_at = now()
       WHERE id = $1`,
      [clk.id, reason],
    );
    await db.query(
      `INSERT INTO storage_clock_events (
         clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
         responsibility, effective_at, actor_id, reason
       ) VALUES ($1,$2,$3,'golden_sample_custody_activated',$4,'cancelled_stopped','system',now(),$5,$6)`,
      [clk.id, orgId, itemId, clk.status, actorId, reason],
    );
  }
}

async function cancelPendingRemindersForBenchmark(
  db: DB,
  benchmarkId: string,
  reason: string,
) {
  await db.query(
    `UPDATE golden_sample_reminder_deliveries
     SET status = 'cancelled',
         cancelled_at = COALESCE(cancelled_at, now()),
         cancel_reason = COALESCE(cancel_reason, $2),
         updated_at = now()
     WHERE benchmark_id = $1 AND status = 'queued'`,
    [benchmarkId, reason],
  );
}

async function appendLifecycleEvent(
  db: DB,
  input: {
    benchmarkId: string;
    contractId?: string | null;
    orgId: string;
    warehouseId?: string | null;
    eventType:
      | "contract_selected"
      | "contract_cancelled"
      | "contract_paid_activated"
      | "contract_renewed"
      | "expired_deactivated"
      | "frozen_anomaly"
      | "unfrozen_verified"
      | "replaced_superseded"
      | "retired_custody"
      | "retrieval_requested"
      | "retrieval_completed";
    fromState: string | null;
    toState: string;
    reason?: string | null;
    payload?: Record<string, unknown>;
    actorId?: string | null;
  },
) {
  await db.query(
    `INSERT INTO golden_sample_lifecycle_events (
       benchmark_id, contract_id, org_id, warehouse_id, event_type,
       from_state, to_state, reason, payload, actor_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
    [
      input.benchmarkId,
      input.contractId ?? null,
      input.orgId,
      input.warehouseId ?? null,
      input.eventType,
      input.fromState,
      input.toState,
      input.reason ?? null,
      canonicalJson(input.payload ?? {}),
      input.actorId ?? null,
    ],
  );
}

// ============================================================================
// 1. Versioned Golden Sample Storage Policy Config (§08 / §64.5)
// ============================================================================

export async function getActivePublishedGoldenPolicy(db: DB, policyCode = "GOLDEN-DEFAULT") {
  const row = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_storage_policies
       WHERE policy_code = $1 AND status = 'published'
       ORDER BY version_no DESC
       LIMIT 1`,
      [policyCode],
    )
  ).rows[0];
  if (row) return row;
  return {
    id: null,
    policy_code: policyCode,
    version_no: 1,
    semantic_version: `${policyCode}-fallback-v1`,
    status: "published",
    currency: "USD",
    timezone: "Asia/Shanghai",
    archival_fee_standard_cents: 1500,
    archival_fee_large_cents: 2000,
    include_first_30d_in_archival_fee: false,
    auto_renew_allowed: false,
    term_rates: DEFAULT_TERM_RATES,
    reminder_schedule: DEFAULT_REMINDER_SCHEDULE,
  };
}

export async function listGoldenStoragePolicies(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "golden.policy_manage");
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_storage_policies ORDER BY policy_code ASC, version_no DESC`,
    )
  ).rows;
  return {
    policies: rows,
    active_default: await getActivePublishedGoldenPolicy(db),
  };
}

export async function saveGoldenStoragePolicyDraft(db: DB, actor: Actor, rawBody: unknown) {
  await requireStaffPermission(db, actor, "golden.policy_manage");
  const input = saveGoldenPolicyDraftSchema.parse(rawBody ?? {});
  guard(
    input.auto_renew_allowed === false,
    "AUTO_RENEW_FORBIDDEN",
    "Golden Sample custody contracts forbid automatic renewal by policy (§64.5).",
    422,
  );
  const termRates = input.term_rates ?? DEFAULT_TERM_RATES;
  const reminderSchedule = input.reminder_schedule ?? DEFAULT_REMINDER_SCHEDULE;
  const maxVer = (
    await db.query<{ mv: number }>(
      `SELECT COALESCE(MAX(version_no), 0)::int AS mv FROM golden_sample_storage_policies WHERE policy_code = $1`,
      [input.policy_code],
    )
  ).rows[0];
  const nextVer = Number(maxVer?.mv ?? 0) + 1;
  const semanticVersion = `${input.policy_code}-v${nextVer}`;
  const configHash = sha256Hex(
    canonicalJson({
      policy_code: input.policy_code,
      version_no: nextVer,
      currency: input.currency,
      timezone: input.timezone,
      archival_fee_standard_cents: input.archival_fee_standard_cents,
      archival_fee_large_cents: input.archival_fee_large_cents,
      include_first_30d_in_archival_fee: input.include_first_30d_in_archival_fee,
      auto_renew_allowed: false,
      term_rates: termRates,
      reminder_schedule: reminderSchedule,
    }),
  );

  const draft = await one<Record<string, any>>(
    db,
    `INSERT INTO golden_sample_storage_policies (
       policy_code, version_no, semantic_version, status, currency, timezone,
       archival_fee_standard_cents, archival_fee_large_cents,
       include_first_30d_in_archival_fee, auto_renew_allowed,
       term_rates, reminder_schedule, config_hash, created_by, notes
     ) VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,false,$9::jsonb,$10::jsonb,$11,$12,$13)
     RETURNING *`,
    [
      input.policy_code,
      nextVer,
      semanticVersion,
      input.currency,
      input.timezone,
      input.archival_fee_standard_cents,
      input.archival_fee_large_cents,
      input.include_first_30d_in_archival_fee,
      JSON.stringify(termRates),
      JSON.stringify(reminderSchedule),
      configHash,
      actor.id,
      input.notes ?? null,
    ],
  );
  await audit(db, actor, "golden_policy_draft_saved", "golden_sample_storage_policies", String(draft.id), {
    policy_code: input.policy_code,
    version_no: nextVer,
  });
  return draft;
}

export async function publishGoldenStoragePolicy(
  db: DB,
  actor: Actor,
  policyId: string,
  rawBody: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "golden.policy_manage");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = publishGoldenPolicySchema.parse(rawBody ?? {});

  const draft = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_storage_policies WHERE id = $1 FOR UPDATE`,
    [policyId],
  );
  guard(
    draft.status === "draft" || draft.status === "submitted",
    "INVALID_POLICY_STATE",
    `Policy '${draft.semantic_version}' in state '${draft.status}' cannot be published.`,
    409,
  );
  guard(
    draft.created_by !== actor.id && draft.submitted_by !== actor.id,
    "SOD_VIOLATION",
    "Policy publisher must be distinct from draft author/submitter (Separation of Duties).",
    403,
  );

  await db.query(
    `UPDATE golden_sample_storage_policies
     SET status = 'superseded',
         superseded_at = now(),
         updated_at = now()
     WHERE policy_code = $1 AND status = 'published'`,
    [draft.policy_code],
  );

  const published = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_storage_policies
     SET status = 'published',
         published_by = $2,
         published_at = now(),
         notes = COALESCE($3, notes),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [policyId, actor.id, input.notes ?? null],
  );

  await audit(db, actor, "golden_policy_published", "golden_sample_storage_policies", policyId, {
    policy_code: published.policy_code,
    version_no: published.version_no,
  });
  return published;
}

// ============================================================================
// 2. Contract Selection, Formal Receivables, Payment Settlement & Renewal
// ============================================================================

async function cancelPendingGoldenContractAndReceivable(
  db: DB,
  actor: Actor,
  pendingContract: Record<string, any>,
  reason: string,
) {
  if (pendingContract.receivable_obligation_id) {
    const ob = (
      await db.query<{
        id: string;
        state: string;
        applied_payment_intent_id: string | null;
        free_authorization: unknown;
      }>(
        `SELECT id, state, applied_payment_intent_id, free_authorization
         FROM receivable_obligations
         WHERE id = $1
         FOR UPDATE`,
        [pendingContract.receivable_obligation_id],
      )
    ).rows[0];
    if (ob) {
      guard(
        !["processing", "paid", "partially_paid", "refunding", "partially_refunded", "disputed"].includes(ob.state) &&
          !ob.applied_payment_intent_id &&
          !ob.free_authorization,
        "CONTRACT_PAYMENT_IN_PROGRESS",
        "Existing custody contract receivable has an active or settled payment and cannot be replaced cleanly.",
        409,
      );
      await db.query(
        `UPDATE receivable_obligations
         SET state = 'cancelled', voided_at = COALESCE(voided_at, now()), updated_at = now()
         WHERE id = $1 AND state IN ('open', 'failed', 'expired', 'estimated', 'pending_confirmation')`,
        [ob.id],
      );
      const stmts = (
        await db.query<{ statement_id: string; st_state: string }>(
          `SELECT DISTINCT bsi.statement_id, bs.state AS st_state
           FROM billing_statement_items bsi
           JOIN billing_statements bs ON bs.id = bsi.statement_id
           WHERE bsi.obligation_id = $1 AND bsi.is_active = true`,
          [ob.id],
        )
      ).rows;
      for (const s of stmts) {
        const busyIntent = (
          await db.query<{ id: string }>(
            `SELECT id FROM billing_payment_intents
             WHERE statement_id = $1 AND state IN ('processing', 'succeeded')
             LIMIT 1`,
            [s.statement_id],
          )
        ).rows[0];
        guard(
          s.st_state !== "processing" && s.st_state !== "paid" && !busyIntent,
          "CONTRACT_PAYMENT_IN_PROGRESS",
          "Cannot cancel a billing statement that is currently processing or paid.",
          409,
        );
        await db.query(
          `UPDATE billing_statements SET state = 'superseded', updated_at = now() WHERE id = $1 AND state = 'open'`,
          [s.statement_id],
        );
        await db.query(
          `UPDATE billing_statement_items SET is_active = false WHERE statement_id = $1`,
          [s.statement_id],
        );
        await db.query(
          `UPDATE billing_payment_intents SET state = 'canceled', updated_at = now()
           WHERE statement_id = $1 AND state = 'requires_payment'`,
          [s.statement_id],
        );
        await db.query(
          `UPDATE billing_payment_links
           SET state = 'superseded', revoke_reason = COALESCE(revoke_reason, $2), updated_at = now()
           WHERE statement_id = $1 AND state = 'active'`,
          [s.statement_id, reason],
        );
      }
    }
  }
  await db.query(
    `UPDATE golden_sample_custody_contracts
     SET state = 'cancelled',
         terminated_at = now(),
         termination_reason = $2,
         updated_at = now()
     WHERE id = $1 AND state = 'pending_payment'`,
    [pendingContract.id, reason],
  );
  await appendLifecycleEvent(db, {
    benchmarkId: String(pendingContract.benchmark_id),
    contractId: String(pendingContract.id),
    orgId: String(pendingContract.org_id),
    warehouseId: pendingContract.warehouse_id ? String(pendingContract.warehouse_id) : null,
    eventType: "contract_cancelled",
    fromState: "pending_payment",
    toState: "cancelled",
    reason,
    actorId: actor.id,
  });
}

async function detectArchivalFeeAlreadyPaid(db: DB, benchmark: Record<string, any>): Promise<boolean> {
  const settledContract = (
    await db.query<{ id: string }>(
      `SELECT id FROM golden_sample_custody_contracts
       WHERE benchmark_id = $1 AND paid_at IS NOT NULL
       LIMIT 1`,
      [benchmark.id],
    )
  ).rows[0];
  if (settledContract) return true;

  const settledObligation = (
    await db.query<{ id: string }>(
      `SELECT id FROM receivable_obligations
       WHERE warehouse_item_id = $1
         AND purpose = 'reference_sealing'
         AND state = 'paid'
       LIMIT 1`,
      [benchmark.item_id],
    )
  ).rows[0];
  if (settledObligation) return true;

  if (benchmark.order_id) {
    const orderPaid = (
      await db.query<{ paid_at: Date | null; archived_cnt: number }>(
        `SELECT o.paid_at,
                COALESCE((
                  SELECT SUM(csg.archive_new_golden_samples)::int
                  FROM commerce_service_groups csg
                  WHERE csg.converted_order_id = o.id
                ), 0)::int AS archived_cnt
         FROM orders o
         WHERE o.id = $1 AND o.org_id = $2`,
        [benchmark.order_id, benchmark.org_id],
      )
    ).rows[0];
    if (orderPaid?.paid_at && Number(orderPaid.archived_cnt) > 0) {
      const claimedRow = (
        await db.query<{ used_slots: number }>(
          `SELECT COUNT(DISTINCT c.benchmark_id)::int AS used_slots
           FROM golden_sample_custody_contracts c
           JOIN golden_sample_benchmarks b ON b.id = c.benchmark_id
           WHERE b.order_id = $1
             AND c.benchmark_id <> $2
             AND c.contract_kind = 'initial'
             AND c.archival_fee_already_paid = true
             AND c.state <> 'cancelled'`,
          [benchmark.order_id, benchmark.id],
        )
      ).rows[0];
      const usedSlots = Number(claimedRow?.used_slots ?? 0);
      if (usedSlots < Number(orderPaid.archived_cnt)) {
        return true;
      }
    }
  }
  return false;
}

function goldenCustodyFees(
  policy: Record<string, any>, contractKind: "initial" | "renewal", archivalAlreadyPaid: boolean,
  sizeTier: GoldenSizeTier, days: GoldenCustodyTermDays,
) {
  const termRates = (policy.term_rates ?? DEFAULT_TERM_RATES) as typeof DEFAULT_TERM_RATES;
  const custodyFeeCents = Number(termRates[sizeTier][String(days) as "30" | "90" | "180" | "365"]);
  const archivalFeeCents = archivalAlreadyPaid
    ? 0
    : sizeTier === "large"
      ? Number(policy.archival_fee_large_cents ?? 2000)
      : Number(policy.archival_fee_standard_cents ?? 1500);
  const first30dCredit =
    contractKind === "initial" && Boolean(policy.include_first_30d_in_archival_fee)
      ? Math.min(Number(termRates[sizeTier]["30"]), custodyFeeCents)
      : 0;
  const totalFeeCents = Math.max(0, archivalFeeCents + custodyFeeCents - first30dCredit);
  return { termRates, custodyFeeCents, archivalFeeCents, first30dCredit, totalFeeCents };
}

export async function createGoldenCustodyContract(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: unknown,
) {
  const input = selectGoldenContractSchema.parse(rawBody ?? {});
  guard(
    input.auto_renew === false,
    "AUTO_RENEW_FORBIDDEN",
    "Golden Sample custody contracts do not support automatic renewal; select an explicit term instead.",
    422,
  );

  const initialBench = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1`,
    [benchmarkId],
  );
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    const orgId = organization(actor)!;
    guard(String(initialBench.org_id) === orgId, "FORBIDDEN", "Golden sample benchmark belongs to another organization.", 403);
  } else {
    await requireStaffPermission(db, actor, "golden.contract_manage");
    const wh = await resolveBenchmarkWarehouseId(db, initialBench);
    await requireFacilities(db, actor, wh);
  }

  await lock(db, `org:${String(initialBench.org_id)}`);
  const benchmark = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, benchmark);
  if (actor.kind !== "customer") await requireFacilities(db, actor, warehouseId);

  guard(
    !String(benchmark.frozen_reason ?? "").startsWith("report_correction:"),
    "BENCHMARK_FROZEN_BY_CORRECTION",
    "Golden Sample benchmark is frozen under a post-publish report correction review.",
    409,
  );
  guard(
    ["sealed", "contract_pending_payment", "active", "expired"].includes(String(benchmark.state)),
    "BENCHMARK_NOT_CONTRACTABLE",
    `Golden Sample benchmark must be QA-approved and vault-sealed before selecting a custody contract (current state: '${benchmark.state}').`,
    409,
  );

  const contractKind: "initial" | "renewal" =
    input.contract_kind ??
    (["active", "expired"].includes(String(benchmark.state)) ? "renewal" : "initial");
  if (contractKind === "initial") {
    guard(
      ["sealed", "contract_pending_payment"].includes(String(benchmark.state)),
      "BENCHMARK_NOT_CONTRACTABLE",
      `Initial contract selection requires 'sealed' or 'contract_pending_payment' state (got '${benchmark.state}').`,
      409,
    );
  } else {
    guard(
      ["active", "expired"].includes(String(benchmark.state)),
      "BENCHMARK_NOT_CONTRACTABLE",
      `Renewal contract requires an activated or expired benchmark (got '${benchmark.state}').`,
      409,
    );
  }

  const sizeTier: GoldenSizeTier = input.size_tier ?? (benchmark.size_tier === "large" ? "large" : "standard");
  const policy = await getActivePublishedGoldenPolicy(db);
  const archivalAlreadyPaid =
    contractKind === "renewal" ? true : await detectArchivalFeeAlreadyPaid(db, benchmark);
  const {termRates, custodyFeeCents, archivalFeeCents, first30dCredit, totalFeeCents} =
    goldenCustodyFees(policy, contractKind, archivalAlreadyPaid, sizeTier, input.term_days);

  // Replace any prior unpaid pending_payment contract cleanly
  const existingPending = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_custody_contracts
       WHERE benchmark_id = $1 AND state = 'pending_payment'
       FOR UPDATE`,
      [benchmark.id],
    )
  ).rows[0];
  guard(
    (input.expected_policy_version === undefined || input.expected_policy_version === policy.semantic_version)
      && (input.expected_total_fee_cents === undefined || input.expected_total_fee_cents === totalFeeCents)
      && (input.expected_pending_contract_id === undefined || input.expected_pending_contract_id === (existingPending?.id ?? null)),
    "VERSION_CONFLICT", "The published terms or open contract have changed. Review the latest quote.", 409,
  );
  if (existingPending) {
    await cancelPendingGoldenContractAndReceivable(
      db,
      actor,
      existingPending,
      `Superseded by new ${input.term_days}d custody contract selection`,
    );
  }

  const contractId = uuid();
  const contractNo = `GSC-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${uuid().slice(0, 6).toUpperCase()}`;
  const currency: "USD" | "CNY" = policy.currency === "CNY" ? "CNY" : "USD";
  const policySnapshot = {
    policy_version_id: policy.id ?? null,
    semantic_version: policy.semantic_version,
    currency,
    timezone: policy.timezone ?? "Asia/Shanghai",
    archival_fee_standard_cents: policy.archival_fee_standard_cents,
    archival_fee_large_cents: policy.archival_fee_large_cents,
    include_first_30d_in_archival_fee: Boolean(policy.include_first_30d_in_archival_fee),
    auto_renew_allowed: false,
    term_rates: termRates,
    reminder_schedule: policy.reminder_schedule ?? DEFAULT_REMINDER_SCHEDULE,
  };

  let obligationRow: Record<string, any> | null = null;
  let statementResult: { statement: Record<string, any>; items: any[] } | null = null;

  await db.query(
    `INSERT INTO golden_sample_custody_contracts (
       id, contract_no, benchmark_id, org_id, warehouse_id, policy_version_id, locked_policy_snapshot,
       contract_kind, size_tier, term_days, auto_renew, currency,
       archival_fee_cents, custody_fee_cents, first_30d_included_credit_cents, total_fee_cents,
       archival_fee_already_paid, state, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,false,$11,$12,$13,$14,$15,$16,'pending_payment',$17)`,
    [
      contractId,
      contractNo,
      benchmark.id,
      benchmark.org_id,
      warehouseId,
      policy.id ?? null,
      canonicalJson(policySnapshot),
      contractKind,
      sizeTier,
      input.term_days,
      currency,
      archivalFeeCents,
      custodyFeeCents,
      first30dCredit,
      totalFeeCents,
      archivalAlreadyPaid,
      actor.id,
    ],
  );

  if (totalFeeCents > 0) {
    obligationRow = await issueGoldenCustodyReceivableObligation(db, actor, {
      org_id: String(benchmark.org_id),
      purpose: contractKind === "initial" ? "reference_sealing" : "reference_renewal",
      currency,
      amount_cents: totalFeeCents,
      order_id: benchmark.order_id ? String(benchmark.order_id) : null,
      warehouse_item_id: String(benchmark.item_id),
      rate_policy_snapshot: {
        ...policySnapshot,
        contract_id: contractId,
        contract_no: contractNo,
        contract_kind: contractKind,
        size_tier: sizeTier,
        term_days: input.term_days,
        archival_fee_cents: archivalFeeCents,
        custody_fee_cents: custodyFeeCents,
        first_30d_included_credit_cents: first30dCredit,
        archival_fee_already_paid: archivalAlreadyPaid,
      },
      source_ref_id: contractId,
      description_en: `Golden Sample ${contractKind === "initial" ? "independent custody" : "custody renewal"} (${benchmark.benchmark_code}, ${input.term_days}d, ${sizeTier})`,
      description_zh: `确认样${contractKind === "initial" ? "独立保管合同" : "续存合同"}（${benchmark.benchmark_code}，${input.term_days}天，${sizeTier === "large" ? "大件" : "标准件"}）`,
    });

    statementResult = await createSecondaryBillingStatement(
      db,
      actor,
      {
        org_id: String(benchmark.org_id),
        obligation_ids: [String(obligationRow.id)],
        expires_in_hours: 168,
        note: input.note ?? `Golden Sample custody ${contractKind} (${benchmark.benchmark_code}, ${input.term_days}d)`,
      },
      { bypassStaffBillingPermission: true },
    );

    await db.query(
      `UPDATE golden_sample_custody_contracts
       SET receivable_obligation_id = $2,
           billing_statement_id = $3,
           updated_at = now()
       WHERE id = $1`,
      [contractId, obligationRow.id, statementResult.statement.id],
    );
  }

  // Update size_tier / transition 'sealed' -> 'contract_pending_payment' (NEVER active without settlement!)
  const prevState = String(benchmark.state);
  const nextBenchState =
    contractKind === "initial" && prevState === "sealed" ? "contract_pending_payment" : prevState;
  const updatedBench = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = $2,
         size_tier = $3,
         custody_contract_id = CASE WHEN $4 = 'initial' THEN $5 ELSE custody_contract_id END,
         customer_approved_by = COALESCE(customer_approved_by, CASE WHEN $6 = 'customer' THEN $7::uuid ELSE customer_approved_by END),
         customer_approved_at = COALESCE(customer_approved_at, CASE WHEN $6 = 'customer' THEN now() ELSE customer_approved_at END),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [
      benchmark.id,
      nextBenchState,
      sizeTier,
      contractKind,
      contractId,
      actor.kind,
      actor.id,
    ],
  );
  await syncReferenceSampleFromBenchmark(db, updatedBench);
  await appendLifecycleEvent(db, {
    benchmarkId: String(benchmark.id),
    contractId,
    orgId: String(benchmark.org_id),
    warehouseId,
    eventType: "contract_selected",
    fromState: prevState,
    toState: nextBenchState,
    reason: input.note ?? `Selected ${input.term_days}d ${contractKind} contract (auto_renew=false)`,
    payload: {
      contract_no: contractNo,
      term_days: input.term_days,
      size_tier: sizeTier,
      total_fee_cents: totalFeeCents,
      archival_fee_already_paid: archivalAlreadyPaid,
      first_30d_included_credit_cents: first30dCredit,
    },
    actorId: actor.id,
  });

  // Only when total_fee_cents === 0 (e.g. policy includes first 30d in already-paid parent archival fee)
  if (totalFeeCents === 0) {
    guard(
      archivalAlreadyPaid && first30dCredit >= custodyFeeCents,
      "CUSTODY_PAYMENT_REQUIRED",
      "Zero-fee custody contract activation is only valid when archival fee was prepaid and covers the initial 30-day term.",
      409,
    );
    await db.query(
      `UPDATE golden_sample_custody_contracts
       SET paid_at = now(), updated_at = now()
       WHERE id = $1`,
      [contractId],
    );
    await activateSettledGoldenContract(db, contractId, null, actor.id, "prepaid_archival_first_30d_included");
  }

  const finalContract = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_custody_contracts WHERE id = $1`,
    [contractId],
  );
  const finalBench = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1`,
    [benchmark.id],
  );

  await audit(db, actor, "golden_custody_contract_created", "golden_sample_custody_contracts", contractId, {
    benchmark_id: benchmark.id,
    contract_kind: contractKind,
    term_days: input.term_days,
    total_fee_cents: totalFeeCents,
    auto_renew: false,
  });

  return {
    contract: finalContract,
    benchmark: finalBench,
    receivable_obligation: obligationRow,
    billing_statement: statementResult?.statement ?? null,
  };
}

async function activateSettledGoldenContract(
  db: DB,
  contractId: string,
  paymentIntentId: string | null,
  actorId: string | null,
  activationSource: string,
) {
  const contract = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_custody_contracts WHERE id = $1 FOR UPDATE`,
    [contractId],
  );
  if (contract.state === "active") return { idempotent: true, contract };
  guard(
    contract.state === "pending_payment",
    "BENCHMARK_NOT_ACTIVATABLE",
    `Cannot activate custody contract in state '${contract.state}'.`,
    409,
  );

  const benchmark = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [contract.benchmark_id],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, benchmark);
  const nowDate = new Date();
  const baseStart =
    contract.contract_kind === "renewal" &&
    benchmark.state === "active" &&
    benchmark.expires_at &&
    new Date(benchmark.expires_at).getTime() > nowDate.getTime()
      ? new Date(benchmark.expires_at)
      : nowDate;
  const startsAtIso = baseStart.toISOString();
  const expiresAtIso = new Date(baseStart.getTime() + Number(contract.term_days) * 86400_000).toISOString();

  // Supersede prior active or expired custody contract on this benchmark
  await db.query(
    `UPDATE golden_sample_custody_contracts
     SET state = 'superseded',
         terminated_at = now(),
         termination_reason = COALESCE(termination_reason, 'Superseded by settled contract ' || $2),
         updated_at = now()
     WHERE benchmark_id = $1 AND id <> $3 AND state IN ('active', 'expired')`,
    [benchmark.id, contract.contract_no, contract.id],
  );

  const updatedContract = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_custody_contracts
     SET state = 'active',
         paid_at = COALESCE(paid_at, now()),
         payment_intent_id = COALESCE(payment_intent_id, $2),
         starts_at = $3::timestamptz,
         expires_at = $4::timestamptz,
         activated_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [contract.id, paymentIntentId, startsAtIso, expiresAtIso],
  );

  const prevBenchState = String(benchmark.state);
  const nextBenchState = prevBenchState === "frozen" ? "frozen" : "active";
  const updatedBench = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = $2,
         custody_contract_id = $3,
         custody_receivable_settled = true,
         expires_at = $4::timestamptz,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmark.id, nextBenchState, String(contract.id), expiresAtIso],
  );

  await cancelPendingRemindersForBenchmark(db, String(benchmark.id), "Contract settled/renewed");
  await stopLiveOrdinaryStorageClocksForGoldenSample(
    db,
    String(benchmark.item_id),
    String(benchmark.org_id),
    actorId,
  );
  await syncReferenceSampleFromBenchmark(db, updatedBench);

  await appendLifecycleEvent(db, {
    benchmarkId: String(benchmark.id),
    contractId: String(contract.id),
    orgId: String(benchmark.org_id),
    warehouseId,
    eventType: contract.contract_kind === "renewal" ? "contract_renewed" : "contract_paid_activated",
    fromState: prevBenchState,
    toState: nextBenchState,
    reason: `Payment-verified Golden Sample contract activation (${activationSource})`,
    payload: {
      contract_no: contract.contract_no,
      term_days: Number(contract.term_days),
      starts_at: startsAtIso,
      expires_at: expiresAtIso,
      payment_intent_id: paymentIntentId,
    },
    actorId,
  });

  await db.query(
    `INSERT INTO outbox_events (type, payload)
     VALUES ('golden.custody_activated', $1::jsonb)`,
    [
      canonicalJson({
        dedupe_key: `golden.custody_activated:${contract.id}`,
        benchmark_id: benchmark.id,
        benchmark_code: benchmark.benchmark_code,
        contract_id: contract.id,
        contract_no: contract.contract_no,
        org_id: benchmark.org_id,
        expires_at: expiresAtIso,
      }),
    ],
  );

  return { idempotent: false, contract: updatedContract, benchmark: updatedBench };
}

/**
 * Transactional settlement hook called inside `settleSecondaryBillingIntent`
 * whenever a secondary billing statement settles obligations with purpose
 * `reference_sealing` or `reference_renewal`.
 */
export async function applyGoldenCustodyContractPaymentSettlement(
  db: DB,
  obligationIds: string[],
  paymentIntentId: string | null,
  _statementId: string | null,
) {
  if (obligationIds.length === 0) return { activated_count: 0 };
  const contracts = (
    await db.query<{ id: string }>(
      `SELECT id
       FROM golden_sample_custody_contracts
       WHERE receivable_obligation_id = ANY($1::uuid[])
         AND state = 'pending_payment'
       ORDER BY created_at ASC
       FOR UPDATE`,
      [obligationIds],
    )
  ).rows;
  let activatedCount = 0;
  for (const c of contracts) {
    const res = await activateSettledGoldenContract(
      db,
      c.id,
      paymentIntentId,
      null,
      "secondary_billing_payment_settled",
    );
    if (!res.idempotent) activatedCount += 1;
  }
  return { activated_count: activatedCount };
}

// ============================================================================
// 3. Expiry Deactivation & Deduplicated Reminders Sweep (§64.5)
// ============================================================================

export async function runGoldenCustodyExpiryAndReminderSweep(
  db: DB,
  nowInput?: Date | string,
) {
  const nowDate = nowInput ? new Date(nowInput) : new Date();
  const nowIso = nowDate.toISOString();

  // 3A. Expire any active benchmark whose fixed custody expiry has elapsed (NO auto-renewal, NO auto-disposal)
  const expiringRows = (
    await db.query<Record<string, any>>(
      `SELECT *
       FROM golden_sample_benchmarks
       WHERE state = 'active' AND expires_at IS NOT NULL AND expires_at <= $1::timestamptz
       FOR UPDATE`,
      [nowIso],
    )
  ).rows;

  const expiredBenchmarkIds: string[] = [];
  for (const bench of expiringRows) {
    const updated = await one<Record<string, any>>(
      db,
      `UPDATE golden_sample_benchmarks
       SET state = 'expired', updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [bench.id],
    );
    if (isUuidString(bench.custody_contract_id)) {
      await db.query(
        `UPDATE golden_sample_custody_contracts
         SET state = 'expired', updated_at = now()
         WHERE id = $1 AND state = 'active'`,
        [bench.custody_contract_id],
      );
    }
    await syncReferenceSampleFromBenchmark(db, updated);
    await appendLifecycleEvent(db, {
      benchmarkId: String(bench.id),
      contractId: isUuidString(bench.custody_contract_id) ? bench.custody_contract_id : null,
      orgId: String(bench.org_id),
      warehouseId: bench.warehouse_id ? String(bench.warehouse_id) : null,
      eventType: "expired_deactivated",
      fromState: "active",
      toState: "expired",
      reason: "Custody term elapsed without renewal; matching calls disabled, physical sample preserved in vault.",
      payload: { expired_at: bench.expires_at, as_of: nowIso },
      actorId: null,
    });
    if (isUuidString(bench.custody_contract_id)) {
      await db.query(
        `INSERT INTO outbox_events (type, payload)
         VALUES ('golden.custody_expired', $1::jsonb)`,
        [
          canonicalJson({
            dedupe_key: `golden.custody_expired:${bench.id}:${bench.custody_contract_id}`,
            benchmark_id: bench.id,
            benchmark_code: bench.benchmark_code,
            contract_id: bench.custody_contract_id,
            org_id: bench.org_id,
            expired_at: bench.expires_at,
          }),
        ],
      );
    }
    expiredBenchmarkIds.push(String(bench.id));
  }

  // 3B. Emit deduplicated pre-expiry and overdue retention reminders
  const reminderCandidates = (
    await db.query<{
      benchmark_id: string;
      benchmark_code: string;
      benchmark_state: string;
      org_id: string;
      expires_at: Date;
      contract_id: string;
      contract_no: string;
      locked_policy_snapshot: Record<string, unknown>;
    }>(
      `SELECT b.id AS benchmark_id, b.benchmark_code, b.state AS benchmark_state,
              b.org_id, b.expires_at, c.id AS contract_id, c.contract_no, c.locked_policy_snapshot
       FROM golden_sample_benchmarks b
       JOIN golden_sample_custody_contracts c ON c.id::text = b.custody_contract_id
       WHERE b.state IN ('active', 'expired')
         AND b.expires_at IS NOT NULL
         AND c.state IN ('active', 'expired')`,
    )
  ).rows;

  let remindersQueued = 0;
  for (const row of reminderCandidates) {
    const rs = ((row.locked_policy_snapshot?.reminder_schedule as Record<string, unknown>) ?? DEFAULT_REMINDER_SCHEDULE) as {
      before_expiry_days?: number[];
      after_expiry_days?: number[];
    };
    const msDiff = new Date(row.expires_at).getTime() - nowDate.getTime();
    const daysRemaining = msDiff / 86400_000;
    const dueStages: string[] = [];

    if (row.benchmark_state === "active" && daysRemaining > 0) {
      for (const d of rs.before_expiry_days ?? DEFAULT_REMINDER_SCHEDULE.before_expiry_days) {
        if (daysRemaining <= Number(d)) dueStages.push(`before_${d}d`);
      }
    } else if (row.benchmark_state === "expired" && msDiff <= 0) {
      const overdueDays = Math.abs(msDiff) / 86400_000;
      for (const d of rs.after_expiry_days ?? DEFAULT_REMINDER_SCHEDULE.after_expiry_days) {
        if (overdueDays >= Number(d)) dueStages.push(`overdue_${d}d`);
      }
    }

    for (const stageCode of dueStages) {
      const inserted = (
        await db.query<{ id: string }>(
          `INSERT INTO golden_sample_reminder_deliveries (
             benchmark_id, contract_id, org_id, stage_code, status
           ) VALUES ($1,$2,$3,$4,'queued')
           ON CONFLICT (benchmark_id, contract_id, stage_code) DO NOTHING
           RETURNING id`,
          [row.benchmark_id, row.contract_id, row.org_id, stageCode],
        )
      ).rows[0];
      if (!inserted) continue;

      const outbox = await one<{ id: string }>(
        db,
        `INSERT INTO outbox_events (type, payload)
         VALUES ('golden.custody_reminder', $1::jsonb)
         RETURNING id`,
        [
          canonicalJson({
            dedupe_key: `golden.custody_reminder:${row.contract_id}:${stageCode}`,
            reminder_id: inserted.id,
            benchmark_id: row.benchmark_id,
            benchmark_code: row.benchmark_code,
            contract_id: row.contract_id,
            contract_no: row.contract_no,
            org_id: row.org_id,
            stage_code: stageCode,
            expires_at: row.expires_at.toISOString(),
          }),
        ],
      );
      await db.query(
        `UPDATE golden_sample_reminder_deliveries SET outbox_event_id = $2, updated_at = now() WHERE id = $1`,
        [inserted.id, outbox.id],
      );
      remindersQueued += 1;
    }
  }

  return {
    as_of: nowIso,
    expired_count: expiredBenchmarkIds.length,
    expired_benchmark_ids: expiredBenchmarkIds,
    reminders_queued: remindersQueued,
  };
}

// ============================================================================
// 4. Freeze, Unfreeze, Replacement, Retirement & Retrieval Lifecycle
// ============================================================================

async function authorizeCustomerOrStaffBenchmarkLifecycle(
  db: DB,
  actor: Actor,
  benchmark: Record<string, any>,
) {
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    const orgId = organization(actor)!;
    guard(String(benchmark.org_id) === orgId, "FORBIDDEN", "Golden sample benchmark belongs to another organization.", 403);
    return;
  }
  await requireStaffPermission(db, actor, "golden.lifecycle_manage");
  const wh = await resolveBenchmarkWarehouseId(db, benchmark);
  await requireFacilities(db, actor, wh);
}

export async function freezeGoldenBenchmark(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: unknown,
) {
  await requireStaffPermission(db, actor, "golden.lifecycle_manage");
  const input = freezeGoldenBenchmarkSchema.parse(rawBody ?? {});

  const benchmark = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, benchmark);
  await requireFacilities(db, actor, warehouseId);
  guard(
    ["sealed", "contract_pending_payment", "active", "expired"].includes(String(benchmark.state)),
    "INVALID_BENCHMARK_STATE",
    `Cannot freeze Golden Sample benchmark in state '${benchmark.state}'.`,
    409,
  );
  guard(
    !String(benchmark.frozen_reason ?? "").startsWith("report_correction:"),
    "BENCHMARK_FROZEN_BY_CORRECTION",
    "Benchmark is already frozen by an active report correction review.",
    409,
  );

  if (input.evidence_media_id) {
    const mediaOk = (
      await db.query<{ id: string }>(
        `SELECT id FROM media_assets WHERE id = $1 AND status = 'ready' AND (item_id = $2 OR org_id = $3)`,
        [input.evidence_media_id, benchmark.item_id, benchmark.org_id],
      )
    ).rows[0];
    guard(mediaOk, "INVALID_EVIDENCE_MEDIA", "Freeze condition evidence photo must be ready and belong to the item or organization.", 422);
  }

  const prevState = String(benchmark.state);
  const reasonTag = `${input.condition_status}:${input.reason}`;
  const updated = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = 'frozen',
         condition_status = $2,
         frozen_reason = $3,
         frozen_by = $4,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmark.id, input.condition_status, reasonTag, actor.id],
  );

  const calloutEvent = await one<{ id: string }>(
    db,
    `INSERT INTO golden_sample_callout_events (
       benchmark_id, org_id, warehouse_id, event_type,
       seal_code_before, vault_location_id, evidence_media_id, note, actor_id
     ) VALUES ($1,$2,$3,'anomaly_frozen',$4,$5,$6,$7,$8)
     RETURNING id`,
    [
      benchmark.id,
      benchmark.org_id,
      warehouseId,
      benchmark.seal_code ?? null,
      benchmark.vault_location_id ?? null,
      input.evidence_media_id ?? null,
      reasonTag,
      actor.id,
    ],
  );

  await syncReferenceSampleFromBenchmark(db, updated);
  await appendLifecycleEvent(db, {
    benchmarkId: String(benchmark.id),
    contractId: isUuidString(benchmark.custody_contract_id) ? benchmark.custody_contract_id : null,
    orgId: String(benchmark.org_id),
    warehouseId,
    eventType: "frozen_anomaly",
    fromState: prevState,
    toState: "frozen",
    reason: reasonTag,
    payload: { condition_status: input.condition_status, previous_state: prevState },
    actorId: actor.id,
  });

  await db.query(
    `INSERT INTO outbox_events (type, payload)
     VALUES ('golden.custody_frozen', $1::jsonb)`,
    [
      canonicalJson({
        dedupe_key: `golden.custody_frozen:${benchmark.id}:${calloutEvent.id}`,
        benchmark_id: benchmark.id,
        benchmark_code: benchmark.benchmark_code,
        org_id: benchmark.org_id,
        condition_status: input.condition_status,
        reason: input.reason,
      }),
    ],
  );

  await audit(db, actor, "golden_benchmark_frozen", "golden_sample_benchmarks", String(benchmark.id), {
    condition_status: input.condition_status,
    reason: input.reason,
  });
  return updated;
}

export async function unfreezeGoldenBenchmark(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "golden.lifecycle_unfreeze");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = unfreezeGoldenBenchmarkSchema.parse(rawBody ?? {});

  const benchmark = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, benchmark);
  await requireFacilities(db, actor, warehouseId);
  guard(
    benchmark.state === "frozen",
    "INVALID_BENCHMARK_STATE",
    `Benchmark must be in 'frozen' state to unfreeze (got '${benchmark.state}').`,
    409,
  );
  guard(
    !String(benchmark.frozen_reason ?? "").startsWith("report_correction:"),
    "BENCHMARK_FROZEN_BY_CORRECTION",
    "Benchmarks frozen by report correction review can only be restored through the report correction resolution flow.",
    409,
  );
  if (String(benchmark.frozen_reason ?? "").startsWith("billing_dispute:")) {
    const openDispute = (
      await db.query<{ id: string }>(
        `SELECT bd.id
         FROM billing_disputes bd
         JOIN billing_statements bs ON bs.id = bd.statement_id
         JOIN billing_statement_items bsi ON bsi.statement_id = bs.id
         JOIN golden_sample_custody_contracts c ON c.receivable_obligation_id = bsi.obligation_id
         WHERE c.benchmark_id = $1
           AND bd.state NOT IN ('won', 'lost', 'warning_closed', 'resolved_by_staff')
         LIMIT 1`,
        [benchmark.id],
      )
    ).rows[0];
    guard(
      !openDispute,
      "CONTRACT_PAYMENT_IN_PROGRESS",
      "Custody payment dispute must be resolved before unfreezing benchmark.",
      409,
    );
  }
  guard(
    !benchmark.frozen_by || String(benchmark.frozen_by) !== actor.id,
    "SOD_VIOLATION",
    "Unfreezing a benchmark requires an independent supervisor distinct from the operator who froze it.",
    403,
  );

  let targetState: "active" | "expired" | "contract_pending_payment" | "sealed" = "sealed";
  if (benchmark.custody_receivable_settled && isUuidString(benchmark.custody_contract_id)) {
    const expMs = benchmark.expires_at ? new Date(benchmark.expires_at).getTime() : 0;
    targetState = expMs > Date.now() ? "active" : "expired";
  } else {
    const livePending = (
      await db.query<{ id: string }>(
        `SELECT id FROM golden_sample_custody_contracts
         WHERE benchmark_id = $1 AND state = 'pending_payment'
         LIMIT 1`,
        [benchmark.id],
      )
    ).rows[0];
    targetState = livePending ? "contract_pending_payment" : "sealed";
  }

  const updated = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = $2,
         condition_status = 'intact',
         frozen_reason = NULL,
         frozen_by = NULL,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmark.id, targetState],
  );

  await syncReferenceSampleFromBenchmark(db, updated);
  await appendLifecycleEvent(db, {
    benchmarkId: String(benchmark.id),
    contractId: isUuidString(benchmark.custody_contract_id) ? benchmark.custody_contract_id : null,
    orgId: String(benchmark.org_id),
    warehouseId,
    eventType: "unfrozen_verified",
    fromState: "frozen",
    toState: targetState,
    reason: input.reason,
    actorId: actor.id,
  });

  await audit(db, actor, "golden_benchmark_unfrozen", "golden_sample_benchmarks", String(benchmark.id), {
    restored_state: targetState,
    reason: input.reason,
  });
  return updated;
}

/**
 * Automatically freezes Golden Sample benchmarks linked to any obligation hit by a billing dispute
 * so disputed custody benchmarks cannot be called out or matched until payment dispute resolution.
 */
export async function freezeGoldenBenchmarksForBillingDispute(
  db: DB,
  obligationIds: string[],
  providerDisputeId: string,
) {
  if (obligationIds.length === 0) return { frozen_ids: [] as string[] };
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT b.*, c.id AS contract_id
       FROM golden_sample_custody_contracts c
       JOIN golden_sample_benchmarks b ON b.id = c.benchmark_id
       WHERE c.receivable_obligation_id = ANY($1::uuid[])
         AND b.state IN ('active', 'sealed', 'contract_pending_payment', 'expired')
       ORDER BY b.id, c.created_at DESC
       FOR UPDATE OF b`,
      [obligationIds],
    )
  ).rows;
  const frozenIds: string[] = [];
  const seenBenchmarks = new Set<string>();
  for (const bench of rows) {
    const bid = String(bench.id);
    if (seenBenchmarks.has(bid)) continue;
    seenBenchmarks.add(bid);
    const prevState = String(bench.state);
    const reasonTag = `billing_dispute:${providerDisputeId}`;
    const updated = await one<Record<string, any>>(
      db,
      `UPDATE golden_sample_benchmarks
       SET state = 'frozen',
           frozen_reason = $2,
           frozen_by = NULL,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [bench.id, reasonTag],
    );
    await syncReferenceSampleFromBenchmark(db, updated);
    await appendLifecycleEvent(db, {
      benchmarkId: String(bench.id),
      contractId: bench.contract_id ? String(bench.contract_id) : null,
      orgId: String(bench.org_id),
      warehouseId: bench.warehouse_id ? String(bench.warehouse_id) : null,
      eventType: "frozen_anomaly",
      fromState: prevState,
      toState: "frozen",
      reason: reasonTag,
      payload: { provider_dispute_id: providerDisputeId, previous_state: prevState },
      actorId: null,
    });
    frozenIds.push(String(bench.id));
  }
  return { frozen_ids: frozenIds };
}

async function assertNoActiveReferenceReservation(
  db: DB,
  actor: Actor,
  benchmark: Record<string, any>,
  requestedAction: "replace" | "retire" | "retrieve",
) {
  if (benchmark.active_callout_task_id) {
    await audit(pool, actor, "golden_outbound_conflict", "golden_sample_benchmarks", String(benchmark.id), {
      requested_action: requestedAction,
      active_callout_task_id: benchmark.active_callout_task_id,
      reason: "Golden sample benchmark is currently checked out to an inspection task.",
    });
    throw new Problem(
      "BENCHMARK_IN_USE",
      "Golden sample benchmark is currently checked out to an inspection task and must be resealed first.",
      409,
    );
  }
  if (isUuidString(benchmark.reference_sample_id)) {
    const activeRes = (
      await db.query<{ reservation_id: string; group_id: string; order_line_id: string; order_id: string }>(
        `SELECT rr.id AS reservation_id, rr.group_id, g.order_line_id, ol.order_id
         FROM reference_reservations rr
         JOIN inspection_groups g ON g.id = rr.group_id
         JOIN order_lines ol ON ol.id = g.order_line_id
         WHERE rr.reference_id = $1 AND rr.released_at IS NULL
         LIMIT 1`,
        [benchmark.reference_sample_id],
      )
    ).rows[0];
    if (activeRes) {
      await audit(pool, actor, "golden_outbound_conflict", "golden_sample_benchmarks", String(benchmark.id), {
        requested_action: requestedAction,
        reservation_id: activeRes.reservation_id,
        group_id: activeRes.group_id,
        order_id: activeRes.order_id,
        reason: "Golden sample benchmark has an unreleased matching reservation.",
      });
      throw new Problem(
        "BENCHMARK_IN_USE",
        "Golden sample benchmark is reserved by an active matching order and cannot be replaced, retired, or retrieved until released.",
        409,
      );
    }
  }
}

async function guardCustodyTermination(db: DB, benchmark: Record<string, any>) {
  guard(
    !String(benchmark.frozen_reason ?? "").startsWith("report_correction:"),
    "BENCHMARK_FROZEN_BY_CORRECTION",
    "Benchmark is frozen under a report correction review; resolve via report correction first.",
    409,
  );

  const busyObligation = (
    await db.query<{ id: string }>(
      `SELECT ro.id
       FROM golden_sample_custody_contracts c
       JOIN receivable_obligations ro ON ro.id = c.receivable_obligation_id
       WHERE c.benchmark_id = $1 AND ro.state IN ('processing', 'disputed')
       LIMIT 1`,
      [benchmark.id],
    )
  ).rows[0];
  guard(
    !busyObligation,
    "CONTRACT_PAYMENT_IN_PROGRESS",
    "Cannot end custody while a custody contract receivable is processing or disputed.",
    409,
  );
}

export async function replaceGoldenBenchmark(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: unknown,
) {
  const input = replaceGoldenBenchmarkSchema.parse(rawBody ?? {});
  const initialBench = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1`,
    [benchmarkId],
  );
  await authorizeCustomerOrStaffBenchmarkLifecycle(db, actor, initialBench);
  await lock(db, `org:${String(initialBench.org_id)}`);

  const prior = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, prior);
  if (actor.kind !== "customer") await requireFacilities(db, actor, warehouseId);
  guard(
    ["sealed", "contract_pending_payment", "active", "frozen", "expired"].includes(String(prior.state)),
    "INVALID_BENCHMARK_STATE",
    `Benchmark in state '${prior.state}' cannot be replaced.`,
    409,
  );
  await assertNoActiveReferenceReservation(db, actor, prior, "replace");
  await guardCustodyTermination(db, prior);

  const newItem = await one<{
    id: string;
    code: string;
    org_id: string | null;
    identity_state: string;
    custody_state: string;
    warehouse_id: string | null;
    category_slug: string | null;
    label_ready: boolean;
  }>(
    db,
    `SELECT w.id, w.code, w.org_id, w.identity_state, w.custody_state, ${goldenItemSiteSql} AS warehouse_id,
      w.actual_attributes->>'category_slug' AS category_slug,
      (NOT w.label_readback_required OR w.label_readback_verified_at IS NOT NULL) AS label_ready
     FROM warehouse_items w WHERE w.id = $1 FOR UPDATE`,
    [input.new_item_id],
  );
  guard(
    newItem.org_id === prior.org_id,
    "FORBIDDEN",
    "Replacement sample item must belong to the same customer organization.",
    403,
  );
  guard(
    newItem.identity_state === "identified" && ["received", "stored"].includes(newItem.custody_state),
    "INVALID_ITEM_STATE",
    "Replacement sample item must be identified and currently in warehouse custody.",
    422,
  );
  if (actor.kind !== "customer") await requireFacilities(db, actor, newItem.warehouse_id);
  guard(!newItem.category_slug || newItem.category_slug === prior.category_slug, "BENCHMARK_CATEGORY_MISMATCH",
    "Replacement sample category does not match the current benchmark.", 409);
  guard(newItem.label_ready, "LABEL_READBACK_REQUIRED_BEFORE_INSPECTION", "Verify the replacement label before creating a candidate.", 409);
  await assertItemsOutsideQuarantine(db, [newItem.id], "ITEM_QUARANTINED");
  await assertItemNotFrozen(db, [newItem.id]);

  const activeOnNewItem = (
    await db.query<{ id: string }>(
      `SELECT id FROM golden_sample_benchmarks
       WHERE item_id = $1 AND state IN ('candidate','qa_approved','sealed','contract_pending_payment','active','frozen','expired')
       LIMIT 1`,
      [newItem.id],
    )
  ).rows[0];
  guard(
    !activeOnNewItem,
    "BENCHMARK_ALREADY_EXISTS",
    "Replacement physical item is already bound to an active Golden Sample benchmark lifecycle.",
    409,
  );

  const nextId = uuid();
  const nextSnapshot = {
    ...(input.measurement_snapshot ?? {}),
    item_id: newItem.id,
    item_code: newItem.code,
    category_slug: prior.category_slug,
    supersedes_benchmark_id: prior.id,
    ...(input.note ? { note: input.note } : {}),
  };
  const nextSpecHash = sha256Hex(canonicalJson(nextSnapshot));
  const { archivedPrior, nextCandidate } = createSupersededBenchmarkVersion(
    toContract(prior),
    nextId,
    newItem.id,
    nextSpecHash,
    actor.id,
  );

  const mvRow = (
    await db.query<{ mv: number }>(
      `SELECT COALESCE(MAX(version), 0)::int AS mv FROM golden_sample_benchmarks WHERE item_id = $1`,
      [newItem.id],
    )
  ).rows[0];
  const itemVersion = Math.max(nextCandidate.version, Number(mvRow?.mv ?? 0) + 1);
  const nextCode = `GSB-${newItem.code.replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase()}-V${nextCandidate.version}-${nextId.slice(0, 4).toUpperCase()}`;

  const createdCandidate = await one<Record<string, any>>(
    db,
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id,
       category_slug, version, state, archived_measurement_spec_hash, measurement_snapshot,
       proposed_by, supersedes_benchmark_id, size_tier
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'candidate',$10,$11::jsonb,$12,$13,$14)
     RETURNING *`,
    [
      nextId,
      nextCode,
      prior.org_id,
      newItem.id,
      prior.order_id ?? null,
      prior.task_id ?? null,
      newItem.warehouse_id,
      prior.category_slug,
      itemVersion,
      nextSpecHash,
      JSON.stringify(nextSnapshot),
      actor.id,
      prior.id,
      prior.size_tier ?? "standard",
    ],
  );

  // Cancel any unpaid pending contract and terminate prior active/expired contract
  const pendingContract = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_custody_contracts WHERE benchmark_id = $1 AND state = 'pending_payment' FOR UPDATE`,
      [prior.id],
    )
  ).rows[0];
  if (pendingContract) {
    await cancelPendingGoldenContractAndReceivable(db, actor, pendingContract, input.reason);
  }
  await db.query(
    `UPDATE golden_sample_custody_contracts
     SET state = 'terminated_retired',
         terminated_at = now(),
         termination_reason = $2,
         updated_at = now()
     WHERE benchmark_id = $1 AND state IN ('active', 'expired')`,
    [prior.id, `Replaced by ${nextCode}: ${input.reason}`],
  );

  const prevState = String(prior.state);
  const retiredPrior = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = 'retired',
         superseded_by_benchmark_id = $2,
         retired_at = now(),
         retired_reason = $3,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [prior.id, nextId, input.reason],
  );

  await cancelPendingRemindersForBenchmark(db, String(prior.id), "Benchmark superseded/retired");
  await syncReferenceSampleFromBenchmark(db, retiredPrior);

  await appendLifecycleEvent(db, {
    benchmarkId: String(prior.id),
    contractId: isUuidString(prior.custody_contract_id) ? prior.custody_contract_id : null,
    orgId: String(prior.org_id),
    warehouseId,
    eventType: "replaced_superseded",
    fromState: prevState,
    toState: "retired",
    reason: input.reason,
    payload: { superseded_by_benchmark_id: nextId, next_benchmark_code: nextCode },
    actorId: actor.id,
  });

  await audit(db, actor, "golden_benchmark_replaced", "golden_sample_benchmarks", String(prior.id), {
    retired_benchmark_id: prior.id,
    new_candidate_id: nextId,
    reason: input.reason,
  });

  return {
    retired_prior: retiredPrior,
    replacement_candidate: createdCandidate,
  };
}

export async function retireGoldenBenchmark(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: unknown,
) {
  const input = retireGoldenBenchmarkSchema.parse(rawBody ?? {});
  const initialBench = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1`,
    [benchmarkId],
  );
  await authorizeCustomerOrStaffBenchmarkLifecycle(db, actor, initialBench);
  await lock(db, `org:${String(initialBench.org_id)}`);

  const benchmark = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, benchmark);
  guard(
    ["sealed", "contract_pending_payment", "active", "expired", "frozen"].includes(String(benchmark.state)),
    "INVALID_BENCHMARK_STATE",
    `Benchmark in state '${benchmark.state}' cannot be retired.`,
    409,
  );
  if (actor.kind !== "customer") await requireFacilities(db, actor, warehouseId);
  await assertNoActiveReferenceReservation(db, actor, benchmark, "retire");
  await guardCustodyTermination(db, benchmark);

  const pendingContract = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_custody_contracts WHERE benchmark_id = $1 AND state = 'pending_payment' FOR UPDATE`,
      [benchmark.id],
    )
  ).rows[0];
  if (pendingContract) {
    await cancelPendingGoldenContractAndReceivable(db, actor, pendingContract, input.reason);
  }

  await db.query(
    `UPDATE golden_sample_custody_contracts
     SET state = 'terminated_retired',
         terminated_at = now(),
         termination_reason = $2,
         updated_at = now()
     WHERE benchmark_id = $1 AND state IN ('active', 'expired')`,
    [benchmark.id, input.reason],
  );

  const prevState = String(benchmark.state);
  const updated = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = 'retired',
         retired_at = COALESCE(retired_at, now()),
         retired_reason = $2,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmark.id, input.reason],
  );

  await cancelPendingRemindersForBenchmark(db, String(benchmark.id), "Benchmark retired");
  await syncReferenceSampleFromBenchmark(db, updated);
  await appendLifecycleEvent(db, {
    benchmarkId: String(benchmark.id),
    contractId: isUuidString(benchmark.custody_contract_id) ? benchmark.custody_contract_id : null,
    orgId: String(benchmark.org_id),
    warehouseId,
    eventType: "retired_custody",
    fromState: prevState,
    toState: "retired",
    reason: input.reason,
    actorId: actor.id,
  });

  await db.query(
    `INSERT INTO outbox_events (type, payload)
     VALUES ('golden.custody_retired', $1::jsonb)`,
    [
      canonicalJson({
        dedupe_key: `golden.custody_retired:${benchmark.id}`,
        benchmark_id: benchmark.id,
        benchmark_code: benchmark.benchmark_code,
        org_id: benchmark.org_id,
        reason: input.reason,
      }),
    ],
  );

  await audit(db, actor, "golden_benchmark_retired", "golden_sample_benchmarks", String(benchmark.id), {
    previous_state: prevState,
    reason: input.reason,
  });
  return updated;
}

export async function requestGoldenBenchmarkRetrieval(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: unknown,
) {
  const input = retrieveGoldenBenchmarkSchema.parse(rawBody ?? {});
  const initialBench = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1`,
    [benchmarkId],
  );
  await authorizeCustomerOrStaffBenchmarkLifecycle(db, actor, initialBench);
  await lock(db, `org:${String(initialBench.org_id)}`);

  const benchmark = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, benchmark);
  guard(
    ["sealed", "contract_pending_payment", "active", "expired", "frozen", "retired"].includes(String(benchmark.state)),
    "INVALID_BENCHMARK_STATE",
    `Benchmark in state '${benchmark.state}' cannot be retrieved.`,
    409,
  );
  await assertNoActiveReferenceReservation(db, actor, benchmark, "retrieve");
  guard(
    !String(benchmark.frozen_reason ?? "").startsWith("report_correction:"),
    "BENCHMARK_FROZEN_BY_CORRECTION",
    "Benchmark is frozen under a report correction review; resolve via report correction first.",
    409,
  );

  const busyRetrievalOb = (
    await db.query<{ id: string }>(
      `SELECT ro.id
       FROM golden_sample_custody_contracts c
       JOIN receivable_obligations ro ON ro.id = c.receivable_obligation_id
       WHERE c.benchmark_id = $1 AND ro.state IN ('processing', 'disputed')
       LIMIT 1`,
      [benchmark.id],
    )
  ).rows[0];
  guard(
    !busyRetrievalOb,
    "CONTRACT_PAYMENT_IN_PROGRESS",
    "Cannot retrieve benchmark while a custody contract receivable is processing or disputed.",
    409,
  );

  const pendingContract = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_custody_contracts WHERE benchmark_id = $1 AND state = 'pending_payment' FOR UPDATE`,
      [benchmark.id],
    )
  ).rows[0];
  if (pendingContract) {
    await cancelPendingGoldenContractAndReceivable(db, actor, pendingContract, input.reason);
  }

  await db.query(
    `UPDATE golden_sample_custody_contracts
     SET state = 'terminated_retrieved',
         terminated_at = now(),
         termination_reason = $2,
         updated_at = now()
     WHERE benchmark_id = $1 AND state IN ('active', 'expired')`,
    [benchmark.id, `${input.disposition_mode}: ${input.reason}`],
  );

  const prevState = String(benchmark.state);
  const updated = await one<Record<string, any>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = 'retrieved',
         retrieved_at = COALESCE(retrieved_at, now()),
         retired_at = COALESCE(retired_at, now()),
         retired_reason = COALESCE(retired_reason, $2),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmark.id, `${input.disposition_mode}: ${input.reason}`],
  );

  await cancelPendingRemindersForBenchmark(db, String(benchmark.id), "Benchmark retrieved");
  await syncReferenceSampleFromBenchmark(db, updated);
  await appendLifecycleEvent(db, {
    benchmarkId: String(benchmark.id),
    contractId: isUuidString(benchmark.custody_contract_id) ? benchmark.custody_contract_id : null,
    orgId: String(benchmark.org_id),
    warehouseId,
    eventType: "retrieval_requested",
    fromState: prevState,
    toState: "retrieved",
    reason: input.reason,
    payload: { disposition_mode: input.disposition_mode, unlocked_for_outbound: true },
    actorId: actor.id,
  });

  await audit(db, actor, "golden_benchmark_retrieval_requested", "golden_sample_benchmarks", String(benchmark.id), {
    disposition_mode: input.disposition_mode,
    reason: input.reason,
  });

  return {
    benchmark: updated,
    outbound_eligible: true,
    disposition_mode: input.disposition_mode,
  };
}

// ============================================================================
// 5. Customer & Staff Scoped Read APIs (PAGE-C28 & Warehouse/Admin Consoles)
// ============================================================================

async function hydrateBenchmarksWithDetails(
  db: DB,
  benchmarks: Record<string, any>[],
) {
  if (benchmarks.length === 0) return [];
  const benchIds = benchmarks.map((b) => String(b.id));
  const contracts = (
    await db.query<Record<string, any>>(
      `SELECT c.*,
              o.obligation_no, o.state AS obligation_state, o.amount_cents AS obligation_amount_cents,
              bs.statement_no, bs.state AS statement_state, bs.expires_at AS statement_expires_at
       FROM golden_sample_custody_contracts c
       LEFT JOIN receivable_obligations o ON o.id = c.receivable_obligation_id
       LEFT JOIN billing_statements bs ON bs.id = c.billing_statement_id
       WHERE c.benchmark_id = ANY($1::uuid[])
       ORDER BY c.created_at DESC`,
      [benchIds],
    )
  ).rows;
  const contractsByBench = new Map<string, Record<string, any>[]>();
  for (const c of contracts) {
    const k = String(c.benchmark_id);
    if (!contractsByBench.has(k)) contractsByBench.set(k, []);
    contractsByBench.get(k)!.push(c);
  }

  return benchmarks.map((b) => {
    const bid = String(b.id);
    const list = contractsByBench.get(bid) ?? [];
    const activeContract = list.find((c) => c.state === "active") ?? null;
    const pendingContract = list.find((c) => c.state === "pending_payment") ?? null;
    let callable = false;
    let callableReason: string | null = null;
    try {
      assertBenchmarkCallableForMatching(toContract(b), String(b.org_id), String(b.category_slug));
      callable = true;
    } catch (err) {
      callableReason = err instanceof Problem ? err.code : "BENCHMARK_NOT_ACTIVE";
    }
    return {
      ...b,
      callable_for_matching: callable,
      callable_blocked_reason: callableReason,
      auto_renew: false,
      active_contract: activeContract,
      pending_contract: pendingContract,
      contracts: list,
    };
  });
}

export async function listCustomerGoldenSamples(db: DB, actor: Actor) {
  const orgId = organization(actor)!;
  const policy = await getActivePublishedGoldenPolicy(db);
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT b.*,
              w.code AS item_code,
              w.custody_state AS item_custody_state,
              sl.code AS vault_location_code,
              o.public_no AS order_public_no,
              o.state AS parent_order_state
       FROM golden_sample_benchmarks b
       JOIN warehouse_items w ON w.id = b.item_id
       LEFT JOIN storage_locations sl ON sl.id = b.vault_location_id
       LEFT JOIN orders o ON o.id = b.order_id
       WHERE b.org_id = $1
       ORDER BY b.created_at DESC`,
      [orgId],
    )
  ).rows;
  return {
    policy,
    auto_renew_allowed: false,
    items: await hydrateBenchmarksWithDetails(db, rows),
  };
}

export async function getCustomerGoldenSampleDetail(db: DB, actor: Actor, benchmarkId: string) {
  const orgId = organization(actor)!;
  const bench = await one<Record<string, any>>(
    db,
    `SELECT b.*,
            w.code AS item_code,
            w.custody_state AS item_custody_state,
            sl.code AS vault_location_code,
            o.public_no AS order_public_no,
            o.state AS parent_order_state
     FROM golden_sample_benchmarks b
     JOIN warehouse_items w ON w.id = b.item_id
     LEFT JOIN storage_locations sl ON sl.id = b.vault_location_id
     LEFT JOIN orders o ON o.id = b.order_id
     WHERE b.id = $1`,
    [benchmarkId],
  );
  guard(String(bench.org_id) === orgId, "FORBIDDEN", "Golden sample benchmark belongs to another organization.", 403);
  const hydrated = (await hydrateBenchmarksWithDetails(db, [bench]))[0];
  const lifecycleEvents = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_lifecycle_events WHERE benchmark_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [benchmarkId],
    )
  ).rows;
  const calloutEvents = (
    await db.query<Record<string, any>>(
      `SELECT * FROM golden_sample_callout_events WHERE benchmark_id = $1 ORDER BY created_at DESC LIMIT 30`,
      [benchmarkId],
    )
  ).rows;
  const reports = (
    await db.query<Record<string, any>>(
      `SELECT rbr.id, rbr.report_code, rbr.report_kind, rbr.current_fact_version, rbr.created_at,
              (SELECT MAX(rpr.published_at)
               FROM report_publish_releases rpr
               WHERE rpr.business_report_id = rbr.id) AS published_at
       FROM report_business_reports rbr
       WHERE rbr.org_id = $1
         AND ($2::uuid IS NOT NULL AND (rbr.order_id = $2::uuid OR rbr.id = $3::uuid))
       ORDER BY rbr.created_at DESC
       LIMIT 20`,
      [orgId, bench.order_id ?? null, bench.source_business_report_id ?? null],
    )
  ).rows;

  return {
    benchmark: hydrated,
    lifecycle_events: lifecycleEvents,
    callout_events: calloutEvents,
    related_reports: reports,
    policy: await getActivePublishedGoldenPolicy(db),
  };
}

async function goldenDeskScope(db: DB, actor: Actor) {
  role(actor, "receiver", "inspector", "reviewer", "warehouse_admin", "support", "super_admin");
  const effective = await computeEffectiveStaffPermissions(db, actor);
  const can = (permission: string) => effective.permissions.includes(permission);
  return {
    scope: effective.warehouse_restricted ? effective.allowed_warehouse_ids : null,
    capabilities: {
      contract: can("golden.contract_manage"),
      lifecycle: can("golden.lifecycle_manage"),
      unfreeze: can("golden.lifecycle_unfreeze"),
      policy: can("golden.policy_manage"),
    },
  };
}

const deskProjection = `SELECT b.*, w.code AS item_code, w.custody_state AS item_custody_state,
    sl.code AS vault_location_code, o.public_no AS order_public_no, o.state AS parent_order_state,
    org.name AS organization_name, site.warehouse_code, site.id AS resolved_warehouse_id,
    EXISTS (SELECT 1 FROM reference_reservations rr
            WHERE rr.reference_id = b.reference_sample_id AND rr.released_at IS NULL) AS reserved,
    creator.display_name AS proposed_by_name, qa.display_name AS qa_approved_by_name,
    sealer.display_name AS sealed_by_name, freezer.display_name AS frozen_by_name
  FROM golden_sample_benchmarks b
  JOIN warehouse_items w ON w.id = b.item_id
  JOIN organizations org ON org.id = b.org_id
  LEFT JOIN storage_locations sl ON sl.id = b.vault_location_id
  LEFT JOIN orders o ON o.id = b.order_id AND o.org_id = b.org_id
  LEFT JOIN warehouses site ON site.id = ${goldenBenchmarkSiteSql}
  LEFT JOIN users creator ON creator.id = b.proposed_by
  LEFT JOIN users qa ON qa.id = b.qa_approved_by
  LEFT JOIN users sealer ON sealer.id = b.sealed_by
  LEFT JOIN users freezer ON freezer.id = b.frozen_by`;

export async function listStaffGoldenBenchmarks(
  db: DB,
  actor: Actor,
  filters: { state?: string; org_id?: string; warehouse_id?: string; q?: string; offset?: number; unassigned?: boolean } = {},
) {
  const {scope, capabilities} = await goldenDeskScope(db, actor);
  if (filters.warehouse_id) await requireFacilities(db, actor, filters.warehouse_id);
  const offset = filters.offset ?? 0;
  const limit = 100;
  const {rows} = await db.query<Record<string, any>>(
    `SELECT d.*, count(*) OVER()::integer AS total_count FROM (${deskProjection}) d
     WHERE ($1::text[] IS NULL OR d.resolved_warehouse_id::text = ANY($1))
       AND ($2::text IS NULL OR d.state = $2)
       AND ($3::uuid IS NULL OR d.org_id = $3)
       AND ($4::uuid IS NULL OR d.resolved_warehouse_id = $4)
       AND ($5::text IS NULL OR position(lower($5) in lower(concat_ws(' ', d.benchmark_code, d.seal_code, d.item_code,
             d.order_public_no, d.organization_name, d.warehouse_code))) > 0)
       AND (NOT $6::boolean OR d.resolved_warehouse_id IS NULL)
     ORDER BY d.created_at DESC, d.id DESC LIMIT $7 OFFSET $8`,
    [scope, filters.state ?? null, filters.org_id ?? null, filters.warehouse_id ?? null, filters.q || null,
      Boolean(filters.unassigned), limit, offset],
  );
  return {
    items: await hydrateBenchmarksWithDetails(db, rows), capabilities, offset, limit, total: rows[0]?.total_count ?? 0,
    can_review_unassigned: scope === null,
  };
}

async function goldenContractTerms(db: DB, benchmark: Record<string, any>) {
  const kind = ["active","expired"].includes(benchmark.state) ? "renewal" : "initial";
  const policy = await getActivePublishedGoldenPolicy(db);
  const prepaid = kind === "renewal" || await detectArchivalFeeAlreadyPaid(db, benchmark);
  return {
    kind, currency: policy.currency, policy_version: policy.semantic_version, archival_prepaid: prepaid,
    options: GOLDEN_SIZE_TIERS.flatMap(size_tier => GOLDEN_CUSTODY_TERMS.map(term_days => {
      const fees = goldenCustodyFees(policy, kind, prepaid, size_tier, term_days);
      return {
        size_tier, term_days, archival_fee_cents: fees.archivalFeeCents, custody_fee_cents: fees.custodyFeeCents,
        first_30d_included_credit_cents: fees.first30dCredit, total_fee_cents: fees.totalFeeCents,
        available: fees.totalFeeCents > 0 || (prepaid && fees.first30dCredit >= fees.custodyFeeCents),
      };
    })),
  };
}

// Selection is always server-side, not filtering a warehouse-wide directory after it reaches the browser.
// On submission replaceGoldenBenchmark locks the selected item and rechecks each invariant.
async function goldenReplacementChoices(db: DB, bench: Record<string, any>, scope: string[] | null, q: string) {
  const {rows} = await db.query<Record<string, any>>(
    `SELECT w.id, w.code, w.custody_state, w.received_at, site.warehouse_code, loc.code AS location_code,
            w.actual_attributes->>'category_slug' AS category_slug
     FROM warehouse_items w
     LEFT JOIN storage_locations loc ON loc.id = w.location_id
     LEFT JOIN warehouses site ON site.id = ${goldenItemSiteSql}
     WHERE w.org_id = $1 AND w.id <> $2 AND w.identity_state = 'identified'
       AND w.custody_state IN ('received','stored') AND ${customerItemHandlingHoldSql} IS NULL
       AND (NOT w.label_readback_required OR w.label_readback_verified_at IS NOT NULL)
       AND COALESCE(NULLIF(w.actual_attributes->>'category_slug',''), $3) = $3
       AND ($4::text[] IS NULL OR site.id::text = ANY($4))
       AND position(lower($5) in lower(w.code)) > 0
       AND NOT EXISTS (SELECT 1 FROM golden_sample_benchmarks b WHERE b.item_id = w.id
                       AND b.state NOT IN ('retired','retrieved'))
     ORDER BY w.received_at DESC, w.code LIMIT 51`,
    [bench.org_id, bench.item_id, bench.category_slug, scope, q],
  );
  return {items: rows.slice(0,50), more: rows.length > 50};
}

export async function getStaffGoldenBenchmarkDetail(db: DB, actor: Actor, benchmarkId: string, replacementQuery?: string) {
  const {scope, capabilities} = await goldenDeskScope(db, actor);
  const bench = await one<Record<string, any>>(db, `${deskProjection} WHERE b.id = $1`, [benchmarkId]);
  await requireFacilities(db, actor, bench.resolved_warehouse_id);
  const hydrated = (await hydrateBenchmarksWithDetails(db, [bench]))[0];
  const lifecycleEvents = (await db.query(
    `SELECT e.*, u.display_name AS actor_name FROM golden_sample_lifecycle_events e LEFT JOIN users u ON u.id = e.actor_id
     WHERE e.benchmark_id = $1 ORDER BY e.created_at DESC LIMIT 50`, [benchmarkId],
  )).rows;
  const calloutEvents = (await db.query(
    `SELECT e.*, u.display_name AS actor_name FROM golden_sample_callout_events e LEFT JOIN users u ON u.id = e.actor_id
     WHERE e.benchmark_id = $1 ORDER BY e.created_at DESC LIMIT 30`, [benchmarkId],
  )).rows;
  const reminders = (await db.query(
    `SELECT r.status, r.stage_code, r.updated_at, r.cancel_reason, c.contract_no
     FROM golden_sample_reminder_deliveries r JOIN golden_sample_custody_contracts c ON c.id = r.contract_id
     WHERE r.benchmark_id = $1 ORDER BY r.updated_at DESC LIMIT 30`, [benchmarkId],
  )).rows;
  const reservations = (await db.query(
    `SELECT rr.reserved_at, rr.released_at, o.public_no
     FROM reference_reservations rr JOIN inspection_groups g ON g.id = rr.group_id
     JOIN order_lines ol ON ol.id = g.order_line_id JOIN orders o ON o.id = ol.order_id
     WHERE rr.reference_id = $1 AND o.org_id = $2 ORDER BY rr.released_at NULLS FIRST, rr.reserved_at DESC LIMIT 30`,
    [bench.reference_sample_id, bench.org_id],
  )).rows;
  const lineage = (await db.query(
    `SELECT b.id, b.benchmark_code, b.state, b.version FROM golden_sample_benchmarks b
     JOIN warehouse_items w ON w.id = b.item_id WHERE b.id IN ($1,$2) AND b.org_id = $3
       AND ($4::text[] IS NULL OR ${goldenBenchmarkSiteSql}::text = ANY($4))`,
    [bench.supersedes_benchmark_id, bench.superseded_by_benchmark_id, bench.org_id, scope],
  )).rows;
  const contractable = ["sealed","contract_pending_payment","active","expired"].includes(bench.state);
  const billingHold = hydrated.contracts.some(c => ["processing","disputed"].includes(c.obligation_state));
  const correction = String(bench.frozen_reason || "").startsWith("report_correction:");
  const canReplace = capabilities.lifecycle && (contractable || bench.state === "frozen") && !billingHold
    && !correction && !bench.active_callout_task_id && !bench.reserved;
  return {
    benchmark: hydrated, capabilities, lifecycle_events: lifecycleEvents, callout_events: calloutEvents,
    reservations, reminders, lineage, payment_in_progress: billingHold, correction_hold: correction,
    terms: capabilities.contract && contractable && !billingHold && !correction ? await goldenContractTerms(db, bench) : null,
    can_replace: canReplace,
    replacement_choices: canReplace && replacementQuery !== undefined ?
      await goldenReplacementChoices(db, bench, scope, replacementQuery) : null,
  };
}

export async function runGoldenSweepAdminAction(
  db: DB,
  actor: Actor,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "golden.lifecycle_manage");
  const asOfRaw = typeof rawBody.as_of === "string" && rawBody.as_of.trim() ? rawBody.as_of.trim() : null;
  if (asOfRaw) {
    guard(
      isDemo(),
      "INVALID_REQUEST",
      "Time-travel sweep override ('as_of') is only permitted in demo/test environments.",
      422,
    );
  }
  const result = await runGoldenCustodyExpiryAndReminderSweep(db, asOfRaw ?? undefined);
  await audit(db, actor, "golden_custody_sweep_executed", "golden_sample_custody_contracts", null, result);
  return result;
}
