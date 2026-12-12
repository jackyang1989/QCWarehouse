import sharp from "sharp";
import { reportMediaSource } from "./report-evidence";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "../db";
import { appOrigin } from "./auth";
import { audit, guard, hash, idempotent, lock, one, organization, Problem, uuid, type Actor } from "./common";
import { renderQrSvg } from "./qr-code";
import { requireStaffPermission } from "./rbac-admin";
import {
  customerCorrectionNotice,
  customerReportReviewScope,
  EXTERNAL_RECALL_DISCLAIMER_EN,
  EXTERNAL_RECALL_DISCLAIMER_ZH,
} from "./report-corrections";
import {
  canonicalJson,
  sha256Canonical,
  type ReportArtifactKind,
  type ReportLocale,
} from "./report-facts";
import {
  buildCanonicalRenderDocument,
  fetchAndVerifyStorageObjectBytesOutOfTx,
  prepareStorageObjectReadPlan,
  renderReportHtml,
  renderReportPdf,
  REPORT_RENDERER_VERSION,
  resolveRenderWriteStorage,
  type StorageObjectReadPlan,
  type TemplateRenderSnapshot,
} from "./report-renderer";
import {
  getDefaultReportTemplateSpecs,
  resolvePublishedReportTemplate,
  type ReportTemplateKind,
} from "./report-templates";

export const SERVICE_SAMPLE_KINDS = [
  "product_inspection",
  "sample_comparison",
  "golden_sample_matching",
] as const;

export type ServiceSampleKind = (typeof SERVICE_SAMPLE_KINDS)[number];

type ReleaseOverrideEntry = {
  release_id: string;
  status: string;
  replacement_release_id: string | null;
  open_review: boolean;
  closed_with_limitations: boolean;
};

// A custody limitation closes the case, not the append-only release hold.
// Derive display state without loosening any artifact, share or revocation gate.
function displayLifecycle(entry?: ReleaseOverrideEntry) {
  if (entry?.status === "revoked") return "revoked";
  if (entry?.status === "superseded_by_revision") return "superseded";
  if (entry?.open_review) return "under_revision";
  if (entry?.closed_with_limitations) return "closed_with_limitations";
  return entry?.status === "under_revision" ? "under_revision" : "valid";
}

async function loadReleaseOverrideMap(
  db: DB,
  releaseIds: string[],
): Promise<Map<string, ReleaseOverrideEntry>> {
  const map = new Map<string, ReleaseOverrideEntry>();
  if (releaseIds.length === 0) return map;
  const rows = (
    await db.query<ReleaseOverrideEntry>(
      `SELECT o.release_id, o.status, o.replacement_release_id,
              bool_or(c.status IN ('open','investigating','reinspection_in_progress','awaiting_qa_revision'))
                OVER (PARTITION BY o.release_id) AS open_review,
              bool_or(c.status='closed_with_limitations') OVER (PARTITION BY o.release_id) AS closed_with_limitations
       FROM report_release_status_overrides o
       LEFT JOIN report_correction_cases c ON c.id=o.correction_case_id AND c.org_id=o.org_id
         AND c.business_report_id=o.business_report_id
       WHERE o.release_id = ANY($1::uuid[])
       ORDER BY o.created_at DESC, o.id DESC`,
      [releaseIds],
    )
  ).rows;
  for (const r of rows) {
    const existing = map.get(r.release_id);
    if (!existing) {
      map.set(r.release_id, r);
      continue;
    }
    // 'revoked' is strictly terminal for a historical release even after later revisions
    if (r.status === "revoked" && existing.status !== "revoked") {
      map.set(r.release_id, {
        ...r,
        replacement_release_id: existing.replacement_release_id ?? r.replacement_release_id,
      });
    }
  }
  return map;
}

async function assertReleaseShareable(db: DB, releaseId: string) {
  const ov = (await loadReleaseOverrideMap(db, [releaseId])).get(releaseId);
  if (ov?.status === "revoked") {
    throw new Problem(
      "REPORT_RELEASE_REVOKED",
      "This report release has been revoked due to quality correction.",
      409,
    );
  }
  if (ov?.status === "under_revision") {
    throw new Problem(
      "REPORT_RELEASE_UNDER_REVISION",
      "Sharing is paused while this report release is under post-publish correction review.",
      409,
    );
  }
}

async function assertReleaseNotRevoked(db: DB, releaseId: string) {
  const ov = (await loadReleaseOverrideMap(db, [releaseId])).get(releaseId);
  if (ov?.status === "revoked") {
    throw new Problem(
      "REPORT_RELEASE_REVOKED",
      "This report release has been revoked due to quality correction.",
      409,
    );
  }
}

export const REQUESTABLE_LOCALES = ["en-US", "zh-CN"] as const;

export const requestSupplementalLocaleSchema = z.object({
  locale: z.enum(REQUESTABLE_LOCALES),
  reason: z.string().trim().max(500).optional(),
});

export const createBusinessReportShareSchema = z.object({
  release_id: z.string().uuid().optional(),
  allowed_locales: z.array(z.enum(REQUESTABLE_LOCALES)).min(1).max(2).optional(),
  recipient_label: z.string().trim().max(120).optional(),
  allow_pdf_download: z.boolean().optional(),
  ttl_hours: z.number().int().min(1).max(720).optional(),
});

export const revokeBusinessReportShareSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

export const verifyReportQuerySchema = z.object({
  pdf_sha256: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  locale: z.enum(REQUESTABLE_LOCALES).optional(),
  channel: z.enum(["public_qr", "public_web", "customer_portal", "api"]).optional(),
});

interface ManifestVariantEntry {
  variant_id?: string;
  locale: ReportLocale;
  artifact_kind: ReportArtifactKind;
  generation_revision?: number;
  storage_object_id: string;
  sha256: string;
  byte_length?: number;
  page_count?: number | null;
  source_document_hash?: string;
}

interface ReleaseRow {
  id: string;
  org_id: string;
  business_report_id: string;
  fact_version_id: string;
  order_id: string;
  release_code: string;
  release_kind: "initial_delivery" | "supplemental_locale" | "amendment";
  delivered_locales: ReportLocale[];
  delivered_locale_key: string;
  fact_hash: string;
  bundle_sha256: string;
  published_variants_manifest: ManifestVariantEntry[];
  storage_policy_snapshot: Record<string, unknown>;
  free_storage_started_at: string | null;
  free_storage_until: string | null;
  published_at: string;
  created_at: string;
}

function sha256Hex(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

function safeFilenameToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "report";
}

function requireCustomerOrgId(actor: Actor): string {
  guard(actor.kind === "customer", "FORBIDDEN", "Customer organization context is required.", 403);
  const orgId = organization(actor);
  guard(orgId, "FORBIDDEN", "Customer organization context is required.", 403);
  return orgId;
}

function sanitizeManifestForCustomer(
  entries: unknown,
  allowedLocales?: ReportLocale[],
  allowPdf = true,
): Array<{
  locale: ReportLocale;
  artifact_kind: ReportArtifactKind;
  sha256: string;
  byte_length: number | null;
  page_count: number | null;
  source_document_hash: string | null;
}> {
  if (!Array.isArray(entries)) return [];
  const out: Array<{
    locale: ReportLocale;
    artifact_kind: ReportArtifactKind;
    sha256: string;
    byte_length: number | null;
    page_count: number | null;
    source_document_hash: string | null;
  }> = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const loc = item.locale === "zh-CN" ? "zh-CN" : item.locale === "en-US" ? "en-US" : null;
    const kind =
      item.artifact_kind === "pdf"
        ? "pdf"
        : item.artifact_kind === "online_document"
          ? "online_document"
          : null;
    if (!loc || !kind) continue;
    if (allowedLocales && !allowedLocales.includes(loc)) continue;
    if (!allowPdf && kind === "pdf") continue;
    out.push({
      locale: loc,
      artifact_kind: kind,
      sha256: String(item.sha256 ?? ""),
      byte_length: typeof item.byte_length === "number" ? item.byte_length : null,
      page_count: typeof item.page_count === "number" ? item.page_count : null,
      source_document_hash:
        typeof item.source_document_hash === "string" ? item.source_document_hash : null,
    });
  }
  return out;
}

// A bearer link grants only the released language(s), never the source facts.
// A stale or incomplete historical QA receipt may still identify an immutable
// download; it is not permission to fall back to unverified source text.
type PublishedShareText = Map<ReportLocale, Map<string,string>>;

async function loadPublishedShareText(
  db: DB,
  share: {org_id:string; business_report_id:string; fact_version_id:string; fact_hash:string; allowed_locales: ReportLocale[]},
  artifacts: Map<string,ReturnType<typeof sanitizeManifestForCustomer>[number]>,
): Promise<PublishedShareText> {
  const approved: PublishedShareText = new Map();
  const rows = (await db.query<{
    locale: ReportLocale; published_sha256:string; translation_snapshot_hash:string;
    translation_snapshot: Array<Record<string,unknown>>;
  }>(
    `SELECT v.locale, v.published_sha256, v.translation_snapshot_hash, v.translation_snapshot
       FROM report_language_variants v
       JOIN report_qa_reviews qa ON qa.variant_id=v.id AND qa.org_id=v.org_id
         AND qa.decision='approve' AND qa.invalidated_at IS NULL AND qa.fact_hash=$4
         AND qa.candidate_sha256=v.published_sha256 AND qa.translation_snapshot_hash=v.translation_snapshot_hash
      WHERE v.org_id=$1 AND v.business_report_id=$2 AND v.fact_version_id=$3
        AND v.locale=ANY($5::text[]) AND v.artifact_kind='online_document'
        AND v.published_at IS NOT NULL AND v.qa_status='qa_approved'
      ORDER BY array_position($5::text[],v.locale)`,
    [share.org_id, share.business_report_id, share.fact_version_id, share.fact_hash, share.allowed_locales],
  )).rows;
  for (const row of rows) {
    if (artifacts.get(`${row.locale}:online_document`)?.sha256 !== row.published_sha256 ||
        !Array.isArray(row.translation_snapshot) ||
        sha256Canonical(row.translation_snapshot) !== row.translation_snapshot_hash) continue;
    const labels = new Map<string,string>();
    for (const entry of row.translation_snapshot) {
      if (entry.locale===row.locale && typeof entry.source_key==="string" && typeof entry.translated_text==="string") {
        labels.set(entry.source_key,entry.translated_text);
      }
    }
    approved.set(row.locale,labels);
  }
  return approved;
}

function sanitizeFactsForExternalView(facts: Record<string, unknown> | null | undefined, shared?: PublishedShareText) {
  if (!facts || typeof facts !== "object") return null;
  const preferred = shared?.values().next().value;
  const defectText = (d:Record<string, unknown>, locale:ReportLocale, field:"title"|"description") => {
    if (shared && !shared.has(locale)) return null;
    const text = d[field + (locale === "zh-CN" ? "_zh" : "_en")];
    return typeof text === "string" ? text : null;
  };
  const scopeRaw = (facts.scope && typeof facts.scope === "object" ? facts.scope : {}) as Record<string, unknown>;
  const samplingRaw = (facts.sampling_disclosure && typeof facts.sampling_disclosure === "object"
    ? facts.sampling_disclosure
    : {}) as Record<string, unknown>;

  const rawResults = Array.isArray(facts.inspection_results)
    ? (facts.inspection_results as Array<Record<string, unknown>>)
    : [];
  const rawDefects = Array.isArray(facts.defects) ? (facts.defects as Array<Record<string, unknown>>) : [];
  const compRaw = facts.comparison && typeof facts.comparison === "object"
    ? (facts.comparison as Record<string, unknown>)
    : null;
  const rawSpreads = compRaw && Array.isArray(compRaw.metric_spreads)
    ? (compRaw.metric_spreads as Array<Record<string, unknown>>)
    : [];
  const goldenRaw = facts.golden_benchmark && typeof facts.golden_benchmark === "object"
    ? (facts.golden_benchmark as Record<string, unknown>)
    : null;
  const rawBenchmarks = goldenRaw && Array.isArray(goldenRaw.benchmarks)
    ? (goldenRaw.benchmarks as Array<Record<string, unknown>>)
    : [];
  const rawCalloutEvents = goldenRaw && Array.isArray(goldenRaw.callout_events)
    ? (goldenRaw.callout_events as Array<Record<string, unknown>>)
    : [];

  return {
    business_report_code: typeof facts.business_report_code === "string" ? facts.business_report_code : null,
    report_kind: typeof facts.report_kind === "string" ? facts.report_kind : null,
    scope: {
      order_public_no: typeof scopeRaw.order_public_no === "string" ? scopeRaw.order_public_no : null,
      category_slug: typeof scopeRaw.category_slug === "string" ? scopeRaw.category_slug : null,
      offer_sku_code: typeof scopeRaw.offer_sku_code === "string" ? scopeRaw.offer_sku_code : null,
    },
    sampling_disclosure: {
      selection_method: samplingRaw.selection_method ?? "full",
      declared_qty: Number(samplingRaw.declared_qty ?? 0),
      arrived_physical_qty: Number(samplingRaw.arrived_physical_qty ?? 0),
      selected_for_inspection_qty: Number(samplingRaw.selected_for_inspection_qty ?? 0),
      uninspected_custody_only_qty: Number(samplingRaw.uninspected_custody_only_qty ?? 0),
      inspected_item_codes: Array.isArray(samplingRaw.inspected_item_codes)
        ? samplingRaw.inspected_item_codes.map((x) => String(x))
        : [],
      uninspected_item_codes: Array.isArray(samplingRaw.uninspected_custody_items)
        ? (samplingRaw.uninspected_custody_items as Array<Record<string, unknown>>).map((x) =>
            String(x.item_code ?? "UNINSPECTED"),
          )
        : [],
    },
    measurements: rawResults
      .filter((r) => String(r.component ?? "measurement") !== "packaging")
      .map((r) => ({
        item_key: String(r.item_key ?? ""),
        component: String(r.component ?? "measurement"),
        status: String(r.status ?? "RECORDED"),
        typed_value: !shared || typeof r.typed_value==="number" || typeof r.typed_value==="boolean"
          ? r.typed_value ?? null
          : typeof r.typed_value==="string"
            ? preferred?.get(`result:${r.task_id}:${r.component}:${r.item_key}:typed_value`) ?? null
            : null,
        unit: r.unit ?? null,
        method: shared ? null : r.method ?? null,
        tolerance:
          r.tolerance && typeof r.tolerance === "object"
            ? {
                customer_supplied: (r.tolerance as Record<string, unknown>).customer_supplied === true,
                target: (r.tolerance as Record<string, unknown>).target ?? null,
                plus: (r.tolerance as Record<string, unknown>).plus ?? null,
                minus: (r.tolerance as Record<string, unknown>).minus ?? null,
                within_tolerance:
                  (r.tolerance as Record<string, unknown>).within_customer_tolerance ??
                  (r.tolerance as Record<string, unknown>).within_tolerance ??
                  null,
                deviation: (r.tolerance as Record<string, unknown>).deviation ?? null,
              }
            : null,
      })),
    defects: rawDefects.map((d) => ({
      defect_no: String(d.defect_no ?? d.id ?? ""),
      title: defectText(d,"en-US","title") ?? defectText(d,"zh-CN","title") ?? (shared ? "" : String(d.title ?? "")),
      title_en: defectText(d,"en-US","title"),
      title_zh: defectText(d,"zh-CN","title"),
      severity: String(d.severity ?? ""),
      quantity: Number(d.quantity ?? 1),
      description: defectText(d,"en-US","description") ?? defectText(d,"zh-CN","description") ?? (shared ? "" : String(d.description ?? "")),
      description_en: defectText(d,"en-US","description"),
      description_zh: defectText(d,"zh-CN","description"),
      note: shared ? preferred?.get(`defect:${d.defect_no ?? d.id}:note`) ?? null
        : typeof (d.note_en ?? d.note_zh ?? d.note) === "string" ? String(d.note_en ?? d.note_zh ?? d.note) : null,
      evidence_count: Array.isArray(d.evidence_links) ? d.evidence_links.length : Number(d.evidence_count ?? 0),
    })),
    comparison_spreads: rawSpreads.map((s) => ({
      item_key: String(s.item_key ?? ""),
      unit: String(s.unit ?? ""),
      sample_count_recorded: Number(s.sample_count_recorded ?? 0),
      expected_member_count: Number(s.expected_member_count ?? 0),
      min_value: s.min ?? s.min_value ?? null,
      max_value: s.max ?? s.max_value ?? null,
      diff_value: s.max_minus_min ?? s.diff_value ?? null,
      display_diff: typeof s.display_diff === "string" ? s.display_diff : null,
    })),
    benchmarks: rawBenchmarks.map((b) => ({
      benchmark_code: String(b.benchmark_code ?? ""),
      version: Number(b.version ?? 1),
      seal_code: typeof b.seal_code === "string" ? b.seal_code : null,
      state: String(b.state ?? ""),
      spec_hash: String(b.archived_measurement_spec_hash ?? b.spec_hash ?? ""),
    })),
    benchmark_callout_events: rawCalloutEvents.map((ev) => ({
      event_type: String(ev.event_type ?? ""),
      seal_code_before: typeof ev.seal_code_before === "string" ? ev.seal_code_before : null,
      seal_code_after: typeof ev.seal_code_after === "string" ? ev.seal_code_after : null,
      note: !shared && typeof ev.note === "string" ? ev.note : null,
      created_at: String(ev.created_at ?? ""),
    })),
  };
}

function buildDownstreamActions(orderPublicNo: string, orderState: string) {
  const safeNo = encodeURIComponent(orderPublicNo);
  return [
    {
      action: "return_to_seller",
      label_en: "Return to Seller",
      label_zh: "退回卖家",
      href: `/orders/${safeNo}?disposition=return_to_seller`,
      order_state: orderState,
    },
    {
      action: "forward_to_forwarder",
      label_en: "Forward to Consolidator",
      label_zh: "发往集运仓",
      href: `/orders/${safeNo}?disposition=forward`,
      order_state: orderState,
    },
    {
      action: "ordinary_storage",
      label_en: "Keep in Warehouse Storage",
      label_zh: "保留在库仓储",
      href: `/orders/${safeNo}?disposition=storage`,
      order_state: orderState,
    },
    {
      action: "request_reinspection",
      label_en: "Request Reinspection / Amendment",
      label_zh: "申请复检/修订",
      href: `/orders/${safeNo}?disposition=reinspect`,
      order_state: orderState,
    },
  ];
}

function neutralizeCsvCell(raw: unknown): string {
  const s = raw === null || raw === undefined ? "" : String(raw);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

function normalizeArtifactFormat(raw: string | null | undefined): ReportArtifactKind {
  const f = (raw ?? "pdf").trim().toLowerCase();
  if (f === "html" || f === "online" || f === "online_document") return "online_document";
  if (f === "pdf") return "pdf";
  guard(false, "INVALID_REQUEST", `Unsupported report format '${f}'. Expected 'pdf' or 'html'.`, 422);
}

// ---------- 1. Customer Report Center (E517) ----------

export async function listCustomerBusinessReports(db: DB, actor: Actor) {
  const orgId = requireCustomerOrgId(actor);
  const rows = (
    await db.query<{
      business_report_id: string;
      report_code: string;
      report_kind: string;
      order_id: string;
      order_public_no: string;
      order_state: string;
      current_fact_version: number | null;
      latest_release_id: string;
      latest_release_code: string;
      latest_release_kind: string;
      latest_fact_version_id: string;
      latest_fact_hash: string;
      latest_bundle_sha256: string;
      latest_published_at: string;
      delivered_locales: ReportLocale[];
      free_storage_started_at: string | null;
      free_storage_until: string | null;
    }>(
      `SELECT
         br.id AS business_report_id,
         br.report_code,
         br.report_kind,
         br.order_id,
         o.public_no AS order_public_no,
         o.state AS order_state,
         br.current_fact_version,
         latest.id AS latest_release_id,
         latest.release_code AS latest_release_code,
         latest.release_kind AS latest_release_kind,
         latest.fact_version_id AS latest_fact_version_id,
         latest.fact_hash AS latest_fact_hash,
         latest.bundle_sha256 AS latest_bundle_sha256,
         latest.published_at AS latest_published_at,
         COALESCE(
           ARRAY(
             SELECT DISTINCT u
             FROM report_publish_releases r2, UNNEST(r2.delivered_locales) AS u
             WHERE r2.business_report_id = br.id AND r2.fact_version_id = latest.fact_version_id
             ORDER BY u
           ),
           latest.delivered_locales
         ) AS delivered_locales,
         init_rel.free_storage_started_at,
         init_rel.free_storage_until
       FROM report_business_reports br
       JOIN orders o ON o.id = br.order_id AND o.org_id = br.org_id
       JOIN LATERAL (
         SELECT r.*
         FROM report_publish_releases r
         WHERE r.business_report_id = br.id AND r.org_id = br.org_id
         ORDER BY r.published_at DESC, r.created_at DESC
         LIMIT 1
       ) latest ON true
       LEFT JOIN LATERAL (
         SELECT r.free_storage_started_at, r.free_storage_until
         FROM report_publish_releases r
         WHERE r.business_report_id = br.id AND r.release_kind = 'initial_delivery'
         LIMIT 1
       ) init_rel ON true
       WHERE br.org_id = $1
       ORDER BY latest.published_at DESC`,
      [orgId],
    )
  ).rows;

  const openReqRows = rows.length
    ? (
        await db.query<{
          id: string;
          business_report_id: string;
          requested_locale: ReportLocale;
          status: string;
          requested_at: string;
        }>(
          `SELECT id, business_report_id, requested_locale, status, requested_at
           FROM customer_report_locale_requests
           WHERE org_id = $1 AND business_report_id = ANY($2::uuid[]) AND status IN ('requested', 'in_progress')
           ORDER BY requested_at DESC`,
          [orgId, rows.map((r) => r.business_report_id)],
        )
      ).rows
    : [];

  const releaseIds = rows.map((r) => r.latest_release_id);
  const overrideMap = await loadReleaseOverrideMap(db, releaseIds);

  return rows.map((r) => {
    const delivered = Array.isArray(r.delivered_locales) ? r.delivered_locales : [];
    const availableAdditional = REQUESTABLE_LOCALES.filter((loc) => !delivered.includes(loc));
    const pendingRequests = openReqRows.filter((req) => req.business_report_id === r.business_report_id);
    const lifecycleStatus = displayLifecycle(overrideMap.get(r.latest_release_id));
    return {
      business_report_id: r.business_report_id,
      report_code: r.report_code,
      report_kind: r.report_kind,
      order_id: r.order_id,
      order_public_no: r.order_public_no,
      order_state: r.order_state,
      current_fact_version: r.current_fact_version,
      release_lifecycle_status: lifecycleStatus,
      latest_release: {
        release_id: r.latest_release_id,
        release_code: r.latest_release_code,
        release_kind: r.latest_release_kind,
        fact_version_id: r.latest_fact_version_id,
        fact_hash: r.latest_fact_hash,
        bundle_sha256: r.latest_bundle_sha256,
        published_at: r.latest_published_at,
      },
      delivered_locales: delivered,
      available_additional_locales: availableAdditional,
      pending_locale_requests: pendingRequests,
      free_storage_started_at: r.free_storage_started_at,
      free_storage_until: r.free_storage_until,
      verification_url: `${appOrigin()}/verify/report/${r.report_code}`,
      downstream_actions: buildDownstreamActions(r.order_public_no, r.order_state),
    };
  });
}

// A link in the frozen document carries no capability. Look up the current
// tenant, exact delivered fact, release status and immutable media hash afresh.
export async function getPublishedReportEvidence(db:DB,actor:Actor,factId:string,evidenceId:string) {
  const orgId=requireCustomerOrgId(actor);
  const release=(await db.query<{id:string;order_id:string;facts:Record<string,unknown>}>(
    `select r.id,r.order_id,f.facts from report_publish_releases r
     join report_fact_versions f on f.id=r.fact_version_id and f.org_id=r.org_id and f.business_report_id=r.business_report_id
     where r.fact_version_id=$1 and r.org_id=$2 order by r.published_at desc,r.id desc limit 1`,[factId,orgId])).rows[0];
  guard(release,"NOT_FOUND","Published evidence not found.",404);
  const overrides=await loadReleaseOverrideMap(db,[release.id]);
  guard(!overrides.has(release.id),"NOT_FOUND","Evidence unavailable on this version.",404);
  const refs=Array.isArray(release.facts.evidence_index)?release.facts.evidence_index:[];
  const ref=refs.find(item=>item.evidence_id===evidenceId);
  guard(ref,"NOT_FOUND","Evidence not included in this report.",404);
  const source=await reportMediaSource(db,orgId,release.order_id,{
    evidence_id:evidenceId,original_sha256:ref.original_sha256,media_kind:ref.media_kind,
    annotated_sha256:ref.latest_rendered_sha256,edit_version_id:ref.latest_edit_version_id,
  },"download");
  await audit(db,actor,"open_report_evidence","report_fact_versions",factId,{release_id:release.id,evidence_id:evidenceId});
  if(source.objectId && ref.media_kind==="photo") {
    return {...source,plan:await prepareStorageObjectReadPlan(db,source.objectId)};
  }
  return {...source,plan:null};
}

export async function readPublishedReportEvidence(actor:Actor,factId:string,evidenceId:string) {
  const source=await transaction(db=>getPublishedReportEvidence(db,actor,factId,evidenceId));
  if(!source.plan && !source.local)return source;
  const data=source.plan
    ? (await fetchAndVerifyStorageObjectBytesOutOfTx(source.plan,{expectedSha256:source.sha256})).data
    : source.local!;
  // Re-encode the verified delivery pixels at full resolution. Never expose
  // EXIF/GPS, camera/owner metadata or an embedded, potentially unmasked preview.
  const clean=await sharp(data,{limitInputPixels:60_000_000}).rotate().flatten({background:"#fff"})
    .jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer();
  return {objectId:null,local:clean,mime:"image/jpeg",sha256:hash(clean)};
}

export async function getPublishedReportVideo(db: DB, actor: Actor, businessReportId: string, evidenceId: string) {
  const report = await getCustomerBusinessReportDetail(db,actor,businessReportId);
  guard(report.release_lifecycle_status === "valid" && report.purchased_video_clips.some(clip => clip.evidence_id === evidenceId),
    "NOT_FOUND", "Published video not found for your account.",404);
  // Older M10 links are still resolved against the exact commissioned clip
  // in the released fact, with the same live media checks as the PDF links.
  const orgId = requireCustomerOrgId(actor);
  const clip = (await db.query<{original_sha256:string}>(
    `SELECT item->>'original_sha256' AS original_sha256
       FROM report_publish_releases r
       JOIN report_fact_versions f ON f.id=r.fact_version_id AND f.org_id=r.org_id
         AND f.business_report_id=r.business_report_id
       CROSS JOIN LATERAL jsonb_array_elements(f.facts->'commercial_videos') item
      WHERE r.org_id=$1 AND r.business_report_id=$2 AND r.id=$3 AND item->>'evidence_id'=$4`,
    [orgId,businessReportId,report.releases[0].release_id,evidenceId],
  )).rows[0];
  guard(clip?.original_sha256,"NOT_FOUND","Published video original is unavailable.",404);
  const source = await reportMediaSource(db,orgId,report.order_id,{
    evidence_id:evidenceId,original_sha256:clip.original_sha256,media_kind:"video",
  },"download");
  guard(source.objectId,"NOT_FOUND","Published video original is unavailable.",404);
  return source.objectId;
}

export async function getCustomerBusinessReportDetail(db: DB, actor: Actor, businessReportId: string) {
  const orgId = requireCustomerOrgId(actor);
  const header = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      order_public_no: string;
      order_state: string;
      report_kind: string;
      report_code: string;
      current_fact_version: number | null;
    }>(
      `SELECT br.id, br.org_id, br.order_id, o.public_no AS order_public_no, o.state AS order_state,
              br.report_kind, br.report_code, br.current_fact_version
       FROM report_business_reports br
       JOIN orders o ON o.id = br.order_id AND o.org_id = br.org_id
       WHERE br.id = $1 AND br.org_id = $2`,
      [businessReportId, orgId],
    )
  ).rows[0];
  guard(header, "NOT_FOUND", "Published report not found for your account.", 404);

  const releases = (
    await db.query<ReleaseRow & { fact_version: number }>(
      `SELECT r.*, fv.fact_version
       FROM report_publish_releases r
       JOIN report_fact_versions fv ON fv.id = r.fact_version_id
       WHERE r.business_report_id = $1 AND r.org_id = $2
       ORDER BY fv.fact_version DESC, r.published_at DESC`,
      [header.id, orgId],
    )
  ).rows;
  // Never expose unpublished draft business reports to customers
  guard(releases.length > 0, "NOT_FOUND", "No published report is available yet.", 404);

  const latestFactVersion = releases[0].fact_version;
  const latestFactRow = await one<{ facts: Record<string, unknown>; fact_version: number; fact_hash: string }>(
    db,
    `SELECT facts, fact_version, fact_hash FROM report_fact_versions WHERE id = $1`,
    [releases[0].fact_version_id],
  );

  const currentDeliveredSet = new Set<ReportLocale>();
  for (const rel of releases) {
    if (rel.fact_version === latestFactVersion) {
      for (const loc of rel.delivered_locales) currentDeliveredSet.add(loc);
    }
  }
  const deliveredLocales = Array.from(currentDeliveredSet);
  const availableAdditionalLocales = REQUESTABLE_LOCALES.filter((l) => !currentDeliveredSet.has(l));

  const localeRequests = (
    await db.query<{
      id: string;
      requested_locale: ReportLocale;
      status: string;
      reason: string | null;
      requested_at: string;
      fulfilled_release_id: string | null;
      fulfilled_at: string | null;
    }>(
      `SELECT id, requested_locale, status, reason, requested_at, fulfilled_release_id, fulfilled_at
       FROM customer_report_locale_requests
       WHERE business_report_id = $1 AND org_id = $2
       ORDER BY requested_at DESC`,
      [header.id, orgId],
    )
  ).rows;

  const shares = await listBusinessReportShares(db, actor, header.id);
  const ovMap = await loadReleaseOverrideMap(db, releases.map((r) => r.id));
  const latestCorrectionCase = (
    await db.query<{
      case_code: string;
      status: string;
      correction_kind: string;
      responsibility: string;
      physical_custody_at_open: string;
      revoked_at: string | null;
      closed_at: string | null;
      created_at: string;
    }>(
      `SELECT case_code, status, correction_kind, responsibility, physical_custody_at_open,
              revoked_at::text, closed_at::text, created_at::text
       FROM report_correction_cases
       WHERE business_report_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [header.id],
    )
  ).rows[0] ?? null;
  const latestRelOv = ovMap.get(releases[0].id)?.status;
  // A translation is an additional rendering, not a new inspection. Preserve
  // all delivered languages, but pin the physical request to this exact fact's
  // primary publication (never the primary of an older inspection).
  const primary = releases.filter(r=>r.fact_version_id===releases[0].fact_version_id &&
    (r.release_kind==="initial_delivery" || r.release_kind==="amendment"));
  const reviewRelease = primary.length===1 ? primary[0] : undefined;
  const clipList = (latestRelOv === undefined || latestRelOv === null) && Array.isArray(latestFactRow.facts.commercial_videos)
    ? latestFactRow.facts.commercial_videos : [];
  const verificationUrl = `${appOrigin()}/verify/report/${header.report_code}`;

  return {
    business_report_id: header.id,
    report_code: header.report_code,
    report_kind: header.report_kind,
    order_id: header.order_id,
    order_public_no: header.order_public_no,
    order_state: header.order_state,
    current_fact_version: latestFactRow.fact_version,
    current_fact_hash: latestFactRow.fact_hash,
    release_lifecycle_status: displayLifecycle(ovMap.get(releases[0].id)),
    correction_summary: latestCorrectionCase && {
      ...latestCorrectionCase,
      reason: customerCorrectionNotice(latestCorrectionCase.status).en,
      reason_zh: customerCorrectionNotice(latestCorrectionCase.status).zh,
      reinspection_blocked_reason: latestCorrectionCase.status === "closed_with_limitations"
        ? customerCorrectionNotice(latestCorrectionCase.status).en : null,
    },
    delivered_locales: deliveredLocales,
    available_additional_locales: availableAdditionalLocales,
    locale_requests: localeRequests,
    releases: releases.map((r) => ({
      release_id: r.id,
      release_code: r.release_code,
      release_kind: r.release_kind,
      fact_version: r.fact_version,
      fact_hash: r.fact_hash,
      bundle_sha256: r.bundle_sha256,
      delivered_locales: r.delivered_locales,
      published_at: r.published_at,
      is_current_fact_version: r.fact_version === latestFactVersion,
      override_status: ovMap.get(r.id)?.status ?? null,
      replacement_release_id: ovMap.get(r.id)?.replacement_release_id ?? null,
      free_storage_started_at: r.free_storage_started_at,
      free_storage_until: r.free_storage_until,
      artifacts: sanitizeManifestForCustomer(r.published_variants_manifest).map((a) => ({
        ...a,
        download_url: `/api/v1/me/business-reports/${header.id}/file?locale=${encodeURIComponent(a.locale)}&format=${
          a.artifact_kind === "pdf" ? "pdf" : "html"
        }&release_id=${encodeURIComponent(r.id)}`,
      })),
    })),
    purchased_video_clips: clipList.map(clip => ({
      evidence_id:clip.evidence_id,item_code:clip.item_code,demonstration:clip.demonstration,duration_ms:clip.duration_ms,
      url:`/api/v1/me/business-reports/${header.id}/videos/${clip.evidence_id}`,
    })),
    sanitized_facts: sanitizeFactsForExternalView(latestFactRow.facts),
    shares,
    verification_url: verificationUrl,
    verification_qr_svg: renderQrSvg(verificationUrl, { pxSize: 120, label: header.report_code }),
    csv_export_url: `/api/v1/me/business-reports/${header.id}/export.csv`,
    review_release: reviewRelease ? {
      release_id:reviewRelease.id,release_code:reviewRelease.release_code,fact_version:reviewRelease.fact_version,
    } : null,
    review_items: reviewRelease
      ? (await customerReportReviewScope(db, actor, header.order_id, header.id, reviewRelease.id))?.items ?? []
      : [],
    downstream_actions: buildDownstreamActions(header.order_public_no, header.order_state),
  };
}

export async function downloadCustomerBusinessReportArtifactIsolated(
  actor: Actor,
  businessReportId: string,
  opts: { locale?: string | null; format?: string | null; releaseId?: string | null },
) {
  const orgId = requireCustomerOrgId(actor);
  const locale = (opts.locale === "zh-CN" ? "zh-CN" : "en-US") as ReportLocale;
  const artifactKind = normalizeArtifactFormat(opts.format);

  // Phase 1 TX: authorize org, resolve published release artifact & prepare storage read plan.
  const prep = await transaction(async (db) => {
    const br = (
      await db.query<{ id: string; org_id: string; report_code: string }>(
        `SELECT id, org_id, report_code FROM report_business_reports WHERE id = $1 AND org_id = $2`,
        [businessReportId, orgId],
      )
    ).rows[0];
    guard(br, "NOT_FOUND", "Published report not found for your account.", 404);

    const releases = (
      await db.query<ReleaseRow>(
        opts.releaseId
          ? `SELECT * FROM report_publish_releases WHERE id = $1 AND business_report_id = $2 AND org_id = $3`
          : `SELECT * FROM report_publish_releases WHERE business_report_id = $1 AND org_id = $2 ORDER BY published_at DESC, created_at DESC`,
        opts.releaseId ? [opts.releaseId, br.id, orgId] : [br.id, orgId],
      )
    ).rows;
    guard(releases.length > 0, "REPORT_PUBLISHED_VARIANT_NOT_FOUND", "Requested published report release was not found.", 404);

    let matched: { release: ReleaseRow; item: ManifestVariantEntry } | null = null;
    for (const rel of releases) {
      const list = Array.isArray(rel.published_variants_manifest) ? rel.published_variants_manifest : [];
      const found = list.find((e) => e.locale === locale && e.artifact_kind === artifactKind && e.storage_object_id);
      if (found) {
        matched = { release: rel, item: found };
        break;
      }
    }
    guard(
      matched,
      "REPORT_PUBLISHED_VARIANT_NOT_FOUND",
      `Published ${artifactKind} artifact for locale '${locale}' is not available.`,
      404,
    );

    await assertReleaseNotRevoked(db, matched!.release.id);

    const readPlan = await prepareStorageObjectReadPlan(db, matched!.item.storage_object_id);
    await audit(db, actor, "download_customer_business_report", "report_publish_release", matched!.release.id, {
      business_report_id: br.id,
      locale,
      artifact_kind: artifactKind,
      sha256: matched!.item.sha256,
    });

    return {
      reportCode: br.report_code,
      releaseCode: matched!.release.release_code,
      expectedSha256: matched!.item.sha256,
      readPlan,
    };
  });

  // Phase 2 OUT-OF-TX: stream and SHA-256 verify artifact bytes.
  const fetched = await fetchAndVerifyStorageObjectBytesOutOfTx(prep.readPlan, {
    expectedSha256: prep.expectedSha256,
    artifactKind,
  });

  const ext = artifactKind === "pdf" ? "pdf" : "html";
  return {
    bytes: fetched.data,
    sha256: fetched.sha256,
    content_type: artifactKind === "pdf" ? "application/pdf" : "text/html; charset=utf-8",
    filename: `${safeFilenameToken(prep.reportCode)}-${locale}.${ext}`,
  };
}

export async function exportCustomerBusinessReportCsv(
  db: DB,
  actor: Actor,
  businessReportId: string,
  opts?: { releaseId?: string | null },
) {
  const orgId = requireCustomerOrgId(actor);
  const br = (
    await db.query<{ id: string; report_code: string }>(
      `SELECT id, report_code FROM report_business_reports WHERE id = $1 AND org_id = $2`,
      [businessReportId, orgId],
    )
  ).rows[0];
  guard(br, "NOT_FOUND", "Published report not found for your account.", 404);

  const release = (
    await db.query<{ id: string; fact_version_id: string; release_code: string }>(
      opts?.releaseId
        ? `SELECT id, fact_version_id, release_code FROM report_publish_releases WHERE id = $1 AND business_report_id = $2 AND org_id = $3`
        : `SELECT id, fact_version_id, release_code FROM report_publish_releases WHERE business_report_id = $1 AND org_id = $2 ORDER BY published_at DESC, created_at DESC LIMIT 1`,
      opts?.releaseId ? [opts.releaseId, br.id, orgId] : [br.id, orgId],
    )
  ).rows[0];
  guard(release, "NOT_FOUND", "No published report release found.", 404);
  await assertReleaseNotRevoked(db, release.id);

  const fv = await one<{ facts: Record<string, unknown> }>(
    db,
    `SELECT facts FROM report_fact_versions WHERE id = $1`,
    [release.fact_version_id],
  );
  const safe = sanitizeFactsForExternalView(fv.facts);
  const rawResults = Array.isArray(fv.facts.inspection_results)
    ? (fv.facts.inspection_results as Array<Record<string, unknown>>)
    : [];
  const taskCodeById = new Map<string, string>();
  const tasks = Array.isArray(fv.facts.tasks) ? (fv.facts.tasks as Array<Record<string, unknown>>) : [];
  for (const t of tasks) {
    if (t.id) taskCodeById.set(String(t.id), String(t.item_code ?? String(t.id).slice(0, 8)));
  }

  const lines: string[] = [
    [
      "ReportCode",
      "ReleaseCode",
      "RecordType",
      "SampleCode",
      "ItemKey",
      "Component",
      "Status",
      "Value",
      "Unit",
      "Method",
      "Target",
      "ToleranceMin",
      "ToleranceMax",
      "Severity",
      "Quantity",
      "Note",
    ]
      .map(neutralizeCsvCell)
      .join(","),
  ];

  for (const r of rawResults) {
    const tol = r.tolerance && typeof r.tolerance === "object" ? (r.tolerance as Record<string, unknown>) : {};
    const sampleCode = r.task_id ? taskCodeById.get(String(r.task_id)) ?? "SAMPLE" : "SAMPLE";
    const tolTarget = typeof tol.target === "number" ? tol.target : null;
    const tolPlus = typeof tol.plus === "number" ? tol.plus : null;
    const tolMinus = typeof tol.minus === "number" ? tol.minus : null;
    const tolMinVal = tol.min ?? (tolTarget !== null && tolMinus !== null ? Number((tolTarget - tolMinus).toFixed(4)) : "");
    const tolMaxVal = tol.max ?? (tolTarget !== null && tolPlus !== null ? Number((tolTarget + tolPlus).toFixed(4)) : "");
    lines.push(
      [
        br.report_code,
        release.release_code,
        "measurement",
        sampleCode,
        r.item_key ?? "",
        r.component ?? "",
        r.status ?? "",
        r.typed_value ?? "",
        r.unit ?? "",
        r.method ?? "",
        tol.target ?? "",
        tolMinVal,
        tolMaxVal,
        "",
        "",
        r.reason ?? "",
      ]
        .map(neutralizeCsvCell)
        .join(","),
    );
  }

  for (const d of safe?.defects ?? []) {
    lines.push(
      [
        br.report_code,
        release.release_code,
        "defect",
        "",
        d.defect_no,
        d.title,
        "RECORDED",
        "",
        "",
        "",
        "",
        "",
        "",
        d.severity,
        d.quantity,
        d.note ?? d.description,
      ]
        .map(neutralizeCsvCell)
        .join(","),
    );
  }

  const csvBody = "\uFEFF" + lines.join("\r\n");
  await audit(db, actor, "export_customer_report_csv", "report_publish_release", release.id, {
    business_report_id: br.id,
    row_count: lines.length - 1,
  });
  return {
    csv: csvBody,
    filename: `${safeFilenameToken(br.report_code)}-facts.csv`,
  };
}

export async function createCustomerReportLocaleRequest(
  db: DB,
  actor: Actor,
  businessReportId: string,
  rawInput: unknown,
) {
  const orgId = requireCustomerOrgId(actor);
  const input = requestSupplementalLocaleSchema.parse(rawInput);

  const br = (
    await db.query<{ id: string; org_id: string; order_id: string; report_code: string }>(
      `SELECT id, org_id, order_id, report_code FROM report_business_reports WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [businessReportId, orgId],
    )
  ).rows[0];
  guard(br, "NOT_FOUND", "Published report not found for your account.", 404);

  const releases = (
    await db.query<{ id: string; fact_version_id: string; delivered_locales: ReportLocale[] }>(
      `SELECT id, fact_version_id, delivered_locales
       FROM report_publish_releases
       WHERE business_report_id = $1 AND org_id = $2
       ORDER BY published_at DESC`,
      [br.id, orgId],
    )
  ).rows;
  guard(releases.length > 0, "NOT_FOUND", "Report must be initially published before requesting an additional locale.", 404);

  const latestFactId = releases[0].fact_version_id;
  const alreadyDelivered = releases.some(
    (r) => r.fact_version_id === latestFactId && r.delivered_locales.includes(input.locale),
  );
  guard(
    !alreadyDelivered,
    "REPORT_LOCALE_ALREADY_DELIVERED",
    `Locale '${input.locale}' has already been published for the current report version.`,
    409,
  );

  const existingOpen = (
    await db.query<{ id: string }>(
      `SELECT id FROM customer_report_locale_requests
       WHERE business_report_id = $1 AND requested_locale = $2 AND status IN ('requested', 'in_progress')`,
      [br.id, input.locale],
    )
  ).rows[0];
  guard(
    !existingOpen,
    "REPORT_LOCALE_REQUEST_ALREADY_OPEN",
    `An open request for locale '${input.locale}' already exists.`,
    409,
  );

  const row = await one<Record<string, unknown>>(
    db,
    `INSERT INTO customer_report_locale_requests (
       org_id, business_report_id, order_id, requested_locale, status, reason, requested_by
     ) VALUES ($1, $2, $3, $4, 'requested', $5, $6)
     RETURNING id, business_report_id, order_id, requested_locale, status, reason, requested_at`,
    [orgId, br.id, br.order_id, input.locale, input.reason ?? null, actor.id],
  );

  await db.query(`INSERT INTO outbox_events (type, payload) VALUES ($1, $2::jsonb)`, [
    "report.supplemental_locale_requested",
    JSON.stringify({
      request_id: row.id,
      business_report_id: br.id,
      report_code: br.report_code,
      order_id: br.order_id,
      requested_locale: input.locale,
    }),
  ]);
  await audit(db, actor, "request_supplemental_report_locale", "customer_report_locale_request", String(row.id), {
    business_report_id: br.id,
    requested_locale: input.locale,
  });
  return row;
}

// ---------- 2. Controlled Customer Report Sharing (E517) ----------

export async function listBusinessReportShares(db: DB, actor: Actor, businessReportId: string) {
  const orgId = requireCustomerOrgId(actor);
  const exists = (
    await db.query<{ id: string }>(
      `SELECT id FROM report_business_reports WHERE id = $1 AND org_id = $2`,
      [businessReportId, orgId],
    )
  ).rows[0];
  guard(exists, "NOT_FOUND", "Report not found for your account.", 404);

  return (
    await db.query(
      `SELECT s.id, s.business_report_id, s.release_id, r.release_code, s.token_preview,
              s.allowed_locales, s.recipient_label, s.allow_pdf_download,
              s.expires_at, s.revoked_at, s.revoke_reason, s.access_count, s.last_accessed_at, s.created_at
       FROM business_report_shares s
       JOIN report_publish_releases r ON r.id = s.release_id
       WHERE s.business_report_id = $1 AND s.org_id = $2
       ORDER BY s.created_at DESC`,
      [businessReportId, orgId],
    )
  ).rows;
}

export async function createBusinessReportShare(
  db: DB,
  actor: Actor,
  businessReportId: string,
  rawInput: unknown,
  idempotencyOpts?: { scope: string; key: string },
) {
  const orgId = requireCustomerOrgId(actor);
  const input = createBusinessReportShareSchema.parse(rawInput ?? {});
  let freshSecret: { token: string; share_url: string } | null = null;

  const executeInsert = async () => {
    const br = (
      await db.query<{ id: string; org_id: string; report_code: string }>(
        `SELECT id, org_id, report_code FROM report_business_reports WHERE id = $1 AND org_id = $2`,
        [businessReportId, orgId],
      )
    ).rows[0];
    guard(br, "NOT_FOUND", "Report not found for your account.", 404);

    const releases = (
      await db.query<ReleaseRow>(
        `SELECT * FROM report_publish_releases
         WHERE business_report_id = $1 AND org_id = $2
         ORDER BY published_at DESC, created_at DESC`,
        [br.id, orgId],
      )
    ).rows;
    guard(releases.length > 0, "NOT_FOUND", "Only published reports can be shared.", 404);

    const targetRelease = input.release_id
      ? releases.find((r) => r.id === input.release_id)
      : releases[0];
    guard(targetRelease, "NOT_FOUND", "Specified published release was not found on this report.", 404);
    await assertReleaseShareable(db, targetRelease!.id);

    // Allowed locales are scoped to locales delivered across published releases of that fact version
    const availableLocales = new Set<ReportLocale>();
    for (const r of releases) {
      if (r.fact_version_id === targetRelease!.fact_version_id) {
        for (const loc of r.delivered_locales) availableLocales.add(loc);
      }
    }
    const requestedLocales = Array.from(
      new Set(input.allowed_locales ?? Array.from(availableLocales)),
    ) as ReportLocale[];
    for (const loc of requestedLocales) {
      guard(
        availableLocales.has(loc),
        "INVALID_REQUEST",
        `Locale '${loc}' has not been published for the selected release version.`,
        422,
      );
    }

    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = hash(rawToken);
    const tokenPreview = `${rawToken.slice(0, 6)}...${rawToken.slice(-4)}`;
    const ttlHours = input.ttl_hours ?? 168;
    const allowPdf = input.allow_pdf_download ?? true;

    const share = await one<Record<string, unknown>>(
      db,
      `INSERT INTO business_report_shares (
         org_id, business_report_id, release_id, token_hash, token_preview,
         allowed_locales, recipient_label, allow_pdf_download, expires_at, created_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::text[], $7, $8, now() + make_interval(hours => $9), $10
       )
       RETURNING id, business_report_id, release_id, token_preview, allowed_locales,
                 recipient_label, allow_pdf_download, expires_at, created_at`,
      [
        orgId,
        br.id,
        targetRelease!.id,
        tokenHash,
        tokenPreview,
        requestedLocales,
        input.recipient_label ?? null,
        allowPdf,
        ttlHours,
        actor.id,
      ],
    );

    await audit(db, actor, "create_business_report_share", "business_report_share", String(share.id), {
      business_report_id: br.id,
      release_id: targetRelease!.id,
      allowed_locales: requestedLocales,
      allow_pdf_download: allowPdf,
      ttl_hours: ttlHours,
    });

    freshSecret = { token: rawToken, share_url: `${appOrigin()}/r/b/${rawToken}` };
    // Never store raw bearer token or share URL inside idempotency_keys.response!
    return { share };
  };

  if (idempotencyOpts) {
    const cached = (await idempotent(
      db,
      idempotencyOpts.scope,
      idempotencyOpts.key,
      input,
      executeInsert,
    )) as { share: Record<string, unknown> };
    return freshSecret !== null
      ? { ...cached, token: (freshSecret as { token: string; share_url: string }).token, share_url: (freshSecret as { token: string; share_url: string }).share_url }
      : { ...cached, token: null, share_url: null, replayed: true };
  }

  const res = await executeInsert();
  return { ...res, ...freshSecret! };
}

export async function revokeBusinessReportShare(
  db: DB,
  actor: Actor,
  shareId: string,
  rawInput?: unknown,
) {
  const orgId = requireCustomerOrgId(actor);
  const input = revokeBusinessReportShareSchema.parse(rawInput ?? {});

  const existing = (
    await db.query<{ id: string; business_report_id: string; revoked_at: string | null }>(
      `SELECT id, business_report_id, revoked_at
       FROM business_report_shares
       WHERE id = $1 AND org_id = $2
       FOR UPDATE`,
      [shareId, orgId],
    )
  ).rows[0];
  guard(existing, "NOT_FOUND", "Share link not found for your account.", 404);
  guard(existing.revoked_at === null, "REPORT_SHARE_ALREADY_REVOKED", "This share link has already been revoked.", 409);

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE business_report_shares
     SET revoked_at = now(), revoked_by = $2, revoke_reason = $3
     WHERE id = $1
     RETURNING id, business_report_id, release_id, token_preview, revoked_at, revoke_reason`,
    [existing.id, actor.id, input.reason ?? "revoked_by_customer"],
  );

  await audit(db, actor, "revoke_business_report_share", "business_report_share", existing.id, {
    business_report_id: existing.business_report_id,
  });
  return updated;
}

export async function readPublicBusinessReportShareIsolated(token: string) {
  guard(/^[A-Za-z0-9_-]{32,64}$/.test(token), "REPORT_SHARE_UNAVAILABLE", "This shared report link is invalid or unavailable.", 404);
  const tokenHash = hash(token);

  return transaction(async (db) => {
    const share = (
      await db.query<{
        id: string;
        org_id: string;
        business_report_id: string;
        release_id: string;
        allowed_locales: ReportLocale[];
        recipient_label: string | null;
        allow_pdf_download: boolean;
        expires_at: string;
        revoked_at: string | null;
        fact_version_id: string;
        release_code: string;
        published_at: string;
        fact_hash: string;
        bundle_sha256: string;
        report_code: string;
        report_kind: string;
        order_public_no: string;
      }>(
        `SELECT s.id, s.org_id, s.business_report_id, s.release_id, s.allowed_locales,
                s.recipient_label, s.allow_pdf_download, s.expires_at, s.revoked_at,
                r.fact_version_id, r.release_code, r.published_at, r.fact_hash, r.bundle_sha256,
                br.report_code, br.report_kind, o.public_no AS order_public_no
         FROM business_report_shares s
         JOIN report_publish_releases r ON r.id = s.release_id
         JOIN report_business_reports br ON br.id = s.business_report_id
         JOIN orders o ON o.id = br.order_id
         WHERE s.token_hash = $1
         FOR UPDATE OF s`,
        [tokenHash],
      )
    ).rows[0];

    guard(share, "REPORT_SHARE_UNAVAILABLE", "This shared report link has expired or been revoked.", 410);
    await assertReleaseShareable(db, share.release_id);
    guard(
      share.revoked_at === null && new Date(share.expires_at).getTime() > Date.now(),
      "REPORT_SHARE_UNAVAILABLE",
      "This shared report link has expired or been revoked.",
      410,
    );

    await db.query(
      `UPDATE business_report_shares SET access_count = access_count + 1, last_accessed_at = now() WHERE id = $1`,
      [share.id],
    );

    const siblingReleases = (
      await db.query<{
        id: string;
        release_code: string;
        fact_version_id: string;
        published_variants_manifest: ManifestVariantEntry[];
        fact_version: number;
      }>(
        `SELECT r.id, r.release_code, r.fact_version_id, r.published_variants_manifest, fv.fact_version
         FROM report_publish_releases r
         JOIN report_fact_versions fv ON fv.id = r.fact_version_id
         WHERE r.business_report_id = $1
         ORDER BY fv.fact_version DESC, r.published_at DESC`,
        [share.business_report_id],
      )
    ).rows;

    const latestFactVersion = siblingReleases[0]?.fact_version ?? 1;
    const pinnedFact = await one<{ facts: Record<string, unknown>; fact_version: number }>(
      db,
      `SELECT facts, fact_version FROM report_fact_versions WHERE id = $1`,
      [share.fact_version_id],
    );

    const artifactMap = new Map<string, ReturnType<typeof sanitizeManifestForCustomer>[number]>();
    for (const sr of siblingReleases) {
      if (sr.fact_version_id !== share.fact_version_id) continue;
      for (const a of sanitizeManifestForCustomer(sr.published_variants_manifest, share.allowed_locales, share.allow_pdf_download)) {
        const key = `${a.locale}:${a.artifact_kind}`;
        if (!artifactMap.has(key)) artifactMap.set(key, a);
      }
    }

    const verificationUrl = `${appOrigin()}/verify/report/${share.report_code}`;
    return {
      report_code: share.report_code,
      report_kind: share.report_kind,
      order_public_no: share.order_public_no,
      release_code: share.release_code,
      published_at: share.published_at,
      fact_version: pinnedFact.fact_version,
      fact_hash: share.fact_hash,
      bundle_sha256: share.bundle_sha256,
      is_superseded: pinnedFact.fact_version < latestFactVersion,
      recipient_label: share.recipient_label,
      allowed_locales: share.allowed_locales,
      allow_pdf_download: share.allow_pdf_download,
      expires_at: share.expires_at,
      verification_url: verificationUrl,
      verification_qr_svg: renderQrSvg(verificationUrl, { pxSize: 100, label: share.report_code }),
      artifacts: Array.from(artifactMap.values()).map((a) => ({
        ...a,
        download_url: `/api/v1/public/business-report-shares/${encodeURIComponent(token)}/file?locale=${encodeURIComponent(
          a.locale,
        )}&format=${a.artifact_kind === "pdf" ? "pdf" : "html"}`,
      })),
      sanitized_facts: sanitizeFactsForExternalView(
        pinnedFact.facts, await loadPublishedShareText(db, share, artifactMap),
      ),
    };
  });
}

export async function downloadPublicBusinessReportShareFileIsolated(
  token: string,
  opts: { locale?: string | null; format?: string | null },
) {
  guard(/^[A-Za-z0-9_-]{32,64}$/.test(token), "REPORT_SHARE_UNAVAILABLE", "This shared report link is invalid or unavailable.", 404);
  const tokenHash = hash(token);
  const locale = (opts.locale === "zh-CN" ? "zh-CN" : "en-US") as ReportLocale;
  const artifactKind = normalizeArtifactFormat(opts.format);

  const prep = await transaction(async (db) => {
    const share = (
      await db.query<{
        id: string;
        business_report_id: string;
        release_id: string;
        allowed_locales: ReportLocale[];
        allow_pdf_download: boolean;
        expires_at: string;
        revoked_at: string | null;
        fact_version_id: string;
        report_code: string;
      }>(
        `SELECT s.id, s.business_report_id, s.release_id, s.allowed_locales, s.allow_pdf_download,
                s.expires_at, s.revoked_at, r.fact_version_id, br.report_code
         FROM business_report_shares s
         JOIN report_publish_releases r ON r.id = s.release_id
         JOIN report_business_reports br ON br.id = s.business_report_id
         WHERE s.token_hash = $1`,
        [tokenHash],
      )
    ).rows[0];

    guard(share, "REPORT_SHARE_UNAVAILABLE", "This shared report link has expired or been revoked.", 410);
    await assertReleaseShareable(db, share.release_id);
    guard(
      share.revoked_at === null && new Date(share.expires_at).getTime() > Date.now(),
      "REPORT_SHARE_UNAVAILABLE",
      "This shared report link has expired or been revoked.",
      410,
    );
    guard(
      share.allowed_locales.includes(locale),
      "FORBIDDEN",
      `This share link does not grant access to locale '${locale}'.`,
      403,
    );
    if (artifactKind === "pdf") {
      guard(
        share.allow_pdf_download,
        "FORBIDDEN",
        "PDF download is disabled for this shared report link.",
        403,
      );
    }

    const rels = (
      await db.query<{ published_variants_manifest: ManifestVariantEntry[] }>(
        `SELECT published_variants_manifest
         FROM report_publish_releases
         WHERE business_report_id = $1 AND fact_version_id = $2
         ORDER BY published_at DESC`,
        [share.business_report_id, share.fact_version_id],
      )
    ).rows;

    let item: ManifestVariantEntry | undefined;
    for (const rel of rels) {
      item = (rel.published_variants_manifest ?? []).find(
        (m) => m.locale === locale && m.artifact_kind === artifactKind && m.storage_object_id,
      );
      if (item) break;
    }
    guard(
      item,
      "REPORT_PUBLISHED_VARIANT_NOT_FOUND",
      `Shared ${artifactKind} artifact for locale '${locale}' is not available.`,
      404,
    );

    const readPlan = await prepareStorageObjectReadPlan(db, item!.storage_object_id);
    return {
      reportCode: share.report_code,
      expectedSha256: item!.sha256,
      readPlan,
    };
  });

  const fetched = await fetchAndVerifyStorageObjectBytesOutOfTx(prep.readPlan, {
    expectedSha256: prep.expectedSha256,
    artifactKind,
  });
  const ext = artifactKind === "pdf" ? "pdf" : "html";
  return {
    bytes: fetched.data,
    sha256: fetched.sha256,
    content_type: artifactKind === "pdf" ? "application/pdf" : "text/html; charset=utf-8",
    filename: `${safeFilenameToken(prep.reportCode)}-${locale}.${ext}`,
  };
}

// ---------- 3. Public QR & PDF Hash Verification (E518 · §50) ----------

export async function verifyPublicBusinessReport(
  db: DB,
  params: {
    reportCode: string;
    rawQuery?: unknown;
    ip?: string | null;
    userAgent?: string | null;
  },
) {
  const code = params.reportCode.trim().toUpperCase();
  const parsed = verifyReportQuerySchema.parse(params.rawQuery ?? {});
  const ipHash = params.ip ? sha256Hex(params.ip) : null;
  const uaPreview = params.userAgent ? params.userAgent.slice(0, 160) : null;
  const channel = parsed.channel ?? "public_qr";

  const br = /^RB-[A-Z0-9-]{4,60}$/.test(code)
    ? (
        await db.query<{
          id: string;
          report_code: string;
          report_kind: string;
          order_public_no: string;
          category_slug: string | null;
        }>(
          `SELECT br.id, br.report_code, br.report_kind, o.public_no AS order_public_no,
                  (o.commercial_snapshot->>'category_slug') AS category_slug
           FROM report_business_reports br
           JOIN orders o ON o.id = br.order_id
           WHERE br.report_code = $1`,
          [code],
        )
      ).rows[0]
    : undefined;

  const releases = br
    ? (
        await db.query<{
          id: string;
          release_code: string;
          release_kind: string;
          fact_version_id: string;
          fact_version: number;
          fact_hash: string;
          bundle_sha256: string;
          delivered_locales: ReportLocale[];
          published_variants_manifest: ManifestVariantEntry[];
          published_at: string;
        }>(
          `SELECT r.id, r.release_code, r.release_kind, r.fact_version_id, fv.fact_version,
                  r.fact_hash, r.bundle_sha256, r.delivered_locales, r.published_variants_manifest, r.published_at
           FROM report_publish_releases r
           JOIN report_fact_versions fv ON fv.id = r.fact_version_id
           WHERE r.business_report_id = $1
           ORDER BY fv.fact_version DESC, r.published_at DESC`,
          [br.id],
        )
      ).rows
    : [];

  if (!br || releases.length === 0) {
    const logCode = code.length >= 2 && code.length <= 80 ? code : code.length > 80 ? code.slice(0, 80) : "INVALID_CODE";
    await db.query(
      `INSERT INTO report_verification_events (
         report_code, business_report_id, submitted_pdf_sha256, checked_locale,
         result_status, verification_channel, ip_hash, user_agent_preview
       ) VALUES ($1, NULL, $2, $3, 'not_found', $4, $5, $6)`,
      [logCode, parsed.pdf_sha256 ?? null, parsed.locale ?? null, channel, ipHash, uaPreview],
    );
    return {
      status: "not_found" as const,
      report_code: code,
      verified_at: new Date().toISOString(),
      message_en: "No published inspection report matches this report code.",
      message_zh: "未找到与该报告编号匹配的已发布质检报告。",
    };
  }

  const latestFactVersion = releases[0].fact_version;
  const currentReleases = releases.filter((r) => r.fact_version === latestFactVersion);
  const supersededReleases = releases.filter((r) => r.fact_version < latestFactVersion);

  const currentDeliveredLocales = Array.from(
    new Set(currentReleases.flatMap((r) => r.delivered_locales)),
  ) as ReportLocale[];

  const overrideByReleaseId = await loadReleaseOverrideMap(
    db,
    releases.map((r) => r.id),
  );

  let resultStatus: "valid_current" | "valid_superseded" | "revoked" | "hash_mismatch" = "valid_current";
  let matchedRelease = currentReleases[0];

  if (parsed.pdf_sha256) {
    const matchCurrent = currentReleases.find((r) =>
      (r.published_variants_manifest ?? []).some(
        (m) => m.artifact_kind === "pdf" && m.sha256 === parsed.pdf_sha256 && (!parsed.locale || m.locale === parsed.locale),
      ),
    );
    if (matchCurrent) {
      resultStatus = "valid_current";
      matchedRelease = matchCurrent;
    } else {
      const matchOld = supersededReleases.find((r) =>
        (r.published_variants_manifest ?? []).some(
          (m) => m.artifact_kind === "pdf" && m.sha256 === parsed.pdf_sha256 && (!parsed.locale || m.locale === parsed.locale),
        ),
      );
      if (matchOld) {
        resultStatus = "valid_superseded";
        matchedRelease = matchOld;
      } else {
        resultStatus = "hash_mismatch";
      }
    }
  }

  const matchedOverride = resultStatus === "hash_mismatch" ? undefined : overrideByReleaseId.get(matchedRelease.id);
  if (matchedOverride?.status === "revoked") {
    resultStatus = "revoked";
  } else if (matchedOverride?.status === "superseded_by_revision" && resultStatus === "valid_current") {
    resultStatus = "valid_superseded";
  }

  await db.query(
    `INSERT INTO report_verification_events (
       report_code, business_report_id, matched_release_id, matched_fact_version_id,
       submitted_pdf_sha256, checked_locale, result_status, verification_channel,
       ip_hash, user_agent_preview
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      br.report_code,
      br.id,
      resultStatus === "hash_mismatch" ? null : matchedRelease.id,
      resultStatus === "hash_mismatch" ? null : matchedRelease.fact_version_id,
      parsed.pdf_sha256 ?? null,
      parsed.locale ?? null,
      resultStatus,
      channel,
      ipHash,
      uaPreview,
    ],
  );

  // Build sanitized per-locale PDF fingerprints ONLY (never expose staff/device IDs or private links)
  const currentPdfHashes: Record<string, string> = {};
  for (const rel of currentReleases) {
    if (overrideByReleaseId.get(rel.id)?.status === "revoked") continue;
    for (const m of rel.published_variants_manifest ?? []) {
      if (m.artifact_kind === "pdf" && !currentPdfHashes[m.locale]) {
        currentPdfHashes[m.locale] = m.sha256;
      }
    }
  }

  const replacementCode =
    matchedOverride?.replacement_release_id
      ? releases.find((r) => r.id === matchedOverride.replacement_release_id)?.release_code ?? currentReleases[0].release_code
      : currentReleases[0].release_code;

  const revisionInProgress = Boolean(matchedOverride?.open_review);
  const closedWithLimitations = Boolean(matchedOverride?.closed_with_limitations);
  // Public QR verification must never echo free-form correction/identity notes.
  const notice = resultStatus === "revoked" ? customerCorrectionNotice("revoked")
    : revisionInProgress ? customerCorrectionNotice("open")
    : closedWithLimitations ? customerCorrectionNotice("closed_with_limitations")
    : resultStatus === "valid_superseded" ? customerCorrectionNotice("superseded") : null;
  return {
    status: resultStatus,
    report_code: br.report_code,
    report_kind: br.report_kind,
    order_public_no: br.order_public_no,
    category_slug: br.category_slug,
    current_release_code: currentReleases[0].release_code,
    current_fact_version: latestFactVersion,
    current_fact_hash: currentReleases[0].fact_hash,
    current_published_at: currentReleases[0].published_at,
    delivered_locales: currentDeliveredLocales,
    published_history_count: releases.length,
    matched_release_code: resultStatus === "hash_mismatch" ? null : matchedRelease.release_code,
    matched_fact_version: resultStatus === "hash_mismatch" ? null : matchedRelease.fact_version,
    superseded_by_release_code:
      resultStatus === "valid_superseded" || (resultStatus === "revoked" && currentReleases[0].id !== matchedRelease.id)
        ? replacementCode
        : null,
    current_pdf_sha256_by_locale: currentPdfHashes,
    revision_in_progress: revisionInProgress,
    closed_with_limitations: closedWithLimitations,
    correction_notice_en: notice?.en ?? null,
    correction_notice_zh: notice?.zh ?? null,
    external_recall_disclaimer_en: overrideByReleaseId.size ? EXTERNAL_RECALL_DISCLAIMER_EN : null,
    external_recall_disclaimer_zh: overrideByReleaseId.size ? EXTERNAL_RECALL_DISCLAIMER_ZH : null,
    verified_at: new Date().toISOString(),
  };
}

// ---------- 4. Explicitly Test-Badged Bilingual Public Samples (E519 · §51) ----------

export function buildSampleFactsForKind(kind: ServiceSampleKind): {
  sampleBaseCode: string;
  facts: Record<string, unknown>;
} {
  if (kind === "product_inspection") {
    return {
      sampleBaseCode: "SAMPLE-STD-APPAREL",
      facts: {
        schema_version: "1.0.0",
        report_kind: "product_inspection",
        business_report_code: "SAMPLE-STD-APPAREL",
        scope: {
          order_public_no: "SAMPLE-ORDER-STD",
          category_slug: "apparel-knit",
          offer_sku_code: "QC-STD-01",
        },
        sampling_disclosure: {
          selection_method: "customer_partial_sample",
          declared_qty: 6,
          arrived_physical_qty: 6,
          selected_for_inspection_qty: 3,
          uninspected_custody_only_qty: 3,
          inspected_item_codes: ["SMP-A01", "SMP-A02", "SMP-A03"],
          uninspected_custody_items: [
            { item_code: "SMP-A04" },
            { item_code: "SMP-A05" },
            { item_code: "SMP-A06" },
          ],
        },
        tasks: [
          { id: "smp-t-1", state: "QA_APPROVED", item_code: "SMP-A01", compiled_modules: ["measurements", "visual", "packaging"] },
          { id: "smp-t-2", state: "QA_APPROVED", item_code: "SMP-A02", compiled_modules: ["measurements", "visual", "packaging"] },
          { id: "smp-t-3", state: "QA_APPROVED", item_code: "SMP-A03", compiled_modules: ["measurements", "visual", "packaging"] },
        ],
        inspection_results: [
          {
            id: "sr-1",
            task_id: "smp-t-1",
            item_key: "chest_width",
            component: "measurement",
            status: "RECORDED",
            typed_value: 56.2,
            unit: "cm",
            method: "calibrated_tape",
            tolerance: {
              customer_supplied: true,
              unit: "cm",
              target: 56.0,
              plus: 1.0,
              minus: 1.0,
              within_customer_tolerance: true,
              deviation: 0.2,
            },
          },
          {
            id: "sr-2",
            task_id: "smp-t-2",
            item_key: "chest_width",
            component: "measurement",
            status: "RECORDED",
            typed_value: 57.6,
            unit: "cm",
            method: "calibrated_tape",
            tolerance: {
              customer_supplied: true,
              unit: "cm",
              target: 56.0,
              plus: 1.0,
              minus: 1.0,
              within_customer_tolerance: false,
              deviation: 1.6,
            },
          },
          {
            id: "sr-3",
            task_id: "smp-t-1",
            item_key: "care_label_present",
            component: "packaging",
            status: "RECORDED",
            typed_value: "Present (EN/CN bilingual wash care label attached)",
            unit: "text",
            method: "visual_check",
            tolerance: null,
          },
        ],
        defects: [
          {
            id: "sd-1",
            defect_no: "DEF-SMP-01",
            title_en: "Loose overlock thread at left underarm seam (Test Fixture)",
            title_zh: "左腋下缝线线头松脱（测试样例）",
            severity: "minor",
            quantity: 1,
            description_en: "2.4 cm trailing overlock thread observed on SMP-A02 (Sample fixture).",
            description_zh: "样品 SMP-A02 左腋下拼缝处见约 2.4 cm 外露线头（公开样例演示数据）。",
            note_en: "Demonstration annotation",
            note_zh: "样例批注示例",
            evidence_links: [{ original_sha256: "d".repeat(64) }],
          },
        ],
        evidence_index: [
          {
            evidence_id: "sev-1",
            capture_key: "smp-front-flatlay",
            media_kind: "photo",
            evidence_purpose: "inspection_shot",
            original_sha256: "a".repeat(64),
            latest_rendered_sha256: null,
          },
          {
            evidence_id: "sev-2",
            capture_key: "smp-360-spin",
            media_kind: "video",
            evidence_purpose: "unboxing_video",
            original_sha256: "b".repeat(64),
            latest_rendered_sha256: null,
          },
        ],
      },
    };
  }
  if (kind === "sample_comparison") {
    return {
      sampleBaseCode: "SAMPLE-CMP-APPAREL",
      facts: {
        schema_version: "1.0.0",
        report_kind: "sample_comparison",
        business_report_code: "SAMPLE-CMP-APPAREL",
        scope: {
          order_public_no: "SAMPLE-ORDER-CMP",
          category_slug: "apparel-outerwear",
          offer_sku_code: "QC-CMP-03",
        },
        sampling_disclosure: {
          selection_method: "full",
          declared_qty: 3,
          arrived_physical_qty: 3,
          selected_for_inspection_qty: 3,
          uninspected_custody_only_qty: 0,
          inspected_item_codes: ["SUP-A", "SUP-B", "SUP-C"],
          uninspected_custody_items: [],
        },
        tasks: [
          { id: "cmp-t-1", state: "QA_APPROVED", item_code: "SUP-A", compiled_modules: ["measurements", "comparison"] },
          { id: "cmp-t-2", state: "QA_APPROVED", item_code: "SUP-B", compiled_modules: ["measurements", "comparison"] },
          { id: "cmp-t-3", state: "QA_APPROVED", item_code: "SUP-C", compiled_modules: ["measurements", "comparison"] },
        ],
        inspection_results: [
          { id: "cr-1", task_id: "cmp-t-1", item_key: "fabric_gsm", component: "measurement", status: "RECORDED", typed_value: 418, unit: "g/m2", method: "gsm_cutter", tolerance: null },
          { id: "cr-2", task_id: "cmp-t-2", item_key: "fabric_gsm", component: "measurement", status: "RECORDED", typed_value: 392, unit: "g/m2", method: "gsm_cutter", tolerance: null },
          { id: "cr-3", task_id: "cmp-t-3", item_key: "fabric_gsm", component: "measurement", status: "RECORDED", typed_value: 425, unit: "g/m2", method: "gsm_cutter", tolerance: null },
        ],
        comparison: {
          metric_spreads: [
            {
              item_key: "fabric_gsm",
              unit: "g/m2",
              sample_count_recorded: 3,
              expected_member_count: 3,
              min: 392,
              max: 425,
              max_minus_min: 33,
              values_by_member: {"SUP-A":418,"SUP-B":392,"SUP-C":425},
              display_diff: "33 g/m2 (425 - 392)",
            },
          ],
        },
        defects: [],
        evidence_index: [
          {
            evidence_id: "cev-1",
            capture_key: "cmp-side-by-side",
            media_kind: "photo",
            evidence_purpose: "comparison_matrix",
            original_sha256: "c".repeat(64),
            latest_rendered_sha256: null,
          },
        ],
      },
    };
  }
  return {
    sampleBaseCode: "SAMPLE-GSM-APPAREL",
    facts: {
      schema_version: "1.0.0",
      report_kind: "golden_sample_matching",
      business_report_code: "SAMPLE-GSM-APPAREL",
      scope: {
        order_public_no: "SAMPLE-ORDER-GSM",
        category_slug: "apparel-knit",
        offer_sku_code: "QC-GSM-01",
      },
      sampling_disclosure: {
        selection_method: "full",
        declared_qty: 2,
        arrived_physical_qty: 2,
        selected_for_inspection_qty: 2,
        uninspected_custody_only_qty: 0,
        inspected_item_codes: ["BATCH-01", "BATCH-02"],
        uninspected_custody_items: [],
      },
      tasks: [
        { id: "gsm-t-1", state: "QA_APPROVED", item_code: "BATCH-01", compiled_modules: ["measurements", "golden_match"] },
        { id: "gsm-t-2", state: "QA_APPROVED", item_code: "BATCH-02", compiled_modules: ["measurements", "golden_match"] },
      ],
      inspection_results: [
        {
          id: "gr-1",
          task_id: "gsm-t-1",
          item_key: "body_length",
          component: "measurement",
          status: "RECORDED",
          typed_value: 71.1,
          unit: "cm",
          method: "calibrated_tape",
          tolerance: {
            customer_supplied: true,
            unit: "cm",
            target: 71.0,
            plus: 0.8,
            minus: 0.8,
            within_customer_tolerance: true,
            deviation: 0.1,
          },
        },
        {
          id: "gr-2",
          task_id: "gsm-t-2",
          item_key: "body_length",
          component: "measurement",
          status: "RECORDED",
          typed_value: 71.4,
          unit: "cm",
          method: "calibrated_tape",
          tolerance: {
            customer_supplied: true,
            unit: "cm",
            target: 71.0,
            plus: 0.8,
            minus: 0.8,
            within_customer_tolerance: true,
            deviation: 0.4,
          },
        },
      ],
      golden_benchmark: {
        benchmarks: [
          {
            benchmark_code: "GSB-SAMPLE-001",
            version: 1,
            seal_code: "SEAL-SAMPLE-01",
            state: "active",
            archived_measurement_spec_hash: "e".repeat(64),
            measurement_snapshot: { body_length_cm: 71.0, chest_width_cm: 56.0, fabric_gsm: 420 },
          },
        ],
        callout_events: [
          {
            event_type: "benchmark_callout",
            seal_code_before: "SEAL-SAMPLE-01",
            seal_code_after: "SEAL-SAMPLE-01",
            note: "Sample demonstration callout verification",
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
      },
      defects: [],
      evidence_index: [
        {
          evidence_id: "gev-1",
          capture_key: "gsm-overlay-check",
          media_kind: "photo",
          evidence_purpose: "benchmark_overlay",
          original_sha256: "f".repeat(64),
          latest_rendered_sha256: null,
        },
      ],
    },
  };
}

async function resolveTemplateSnapshotForSample(
  db: DB,
  kind: ServiceSampleKind,
): Promise<TemplateRenderSnapshot> {
  const pub = await resolvePublishedReportTemplate(db, kind as ReportTemplateKind, "apparel");
  if (pub) {
    return {
      version_id: pub.version_id,
      template_code: pub.template_code,
      template_kind: pub.template_kind,
      version_no: pub.version_no,
      semantic_version: pub.semantic_version,
      config_hash: pub.config_hash,
      page_config: pub.page_config,
      sections_config: pub.sections_config,
      copy_bundle: pub.copy_bundle,
    };
  }
  const spec = getDefaultReportTemplateSpecs().find((s) => s.template_kind === kind);
  guard(spec, "SERVER_ERROR", `Missing default template spec for '${kind}'.`, 500);
  const configHash = sha256Hex(
    canonicalJson({
      page_config: spec!.page_config,
      sections_config: spec!.sections_config,
      copy_bundle: spec!.copy_bundle,
    }),
  );
  return {
    version_id: uuid(),
    template_code: spec!.template_code,
    template_kind: spec!.template_kind,
    version_no: 1,
    semantic_version: `${spec!.template_code}@v1`,
    config_hash: configHash,
    page_config: spec!.page_config,
    sections_config: spec!.sections_config,
    copy_bundle: spec!.copy_bundle,
  };
}

// Only the three fixed synthetic datasets have this bilingual presentation.
// Do not translate customer text, alter a frozen fact, or reuse a review made
// before this copy version. Both formats consume the same localized document.
export const SYNTHETIC_REPORT_COPY = "public-example-copy/2";
export function buildSyntheticReportDocument(input: Parameters<typeof buildCanonicalRenderDocument>[0]) {
  const kind = input.facts.report_kind as ServiceSampleKind;
  guard(input.isTestSample && input.factVersionId === null && SERVICE_SAMPLE_KINDS.includes(kind)
    && sha256Canonical(buildSampleFactsForKind(kind).facts) === input.factHash
    && sha256Canonical(input.facts) === input.factHash,
    "SAMPLE_SOURCE_UNVERIFIED", "Only the fixed demonstration facts may use the synthetic copy.", 409);
  const zh = input.locale === "zh-CN";
  const say = (en: string, cn: string) => zh ? cn : en;
  const { document } = buildCanonicalRenderDocument(input);
  const measurementLabels = new Map([
    ["body_length_cm", say("Body length (cm)", "衣长（cm）")],
    ["chest_width_cm", say("Chest width (cm)", "胸宽（cm）")],
    ["fabric_gsm", say("Fabric weight (g/m2)", "面料克重（g/m2）")],
  ]);
  const captions = new Map([
    ["smp-front-flatlay", say("Front flat lay", "正面平铺")],
    ["smp-360-spin", say("Unboxing", "开箱")],
    ["cmp-side-by-side", say("Side by side", "同框对比")],
    ["gsm-overlay-check", say("Benchmark comparison", "确认样对照")],
  ]);
  const localized = {
    ...document,
    category_slug: document.category_slug === "apparel-knit" ? say("Knitwear", "针织服装")
      : document.category_slug === "apparel-outerwear" ? say("Outerwear", "外套") : document.category_slug,
    packaging_items: document.packaging_items.map(row => row.point_key === "care_label_present" ? {
      ...row, point_key: say("Care label", "水洗标"),
      actual_display: row.actual_display === "Present (EN/CN bilingual wash care label attached)"
        ? say("Attached (English and Chinese)", "已附中英双语水洗标") : row.actual_display,
    } : row),
    comparison_spreads: document.comparison_spreads.map(row => ({
      ...row, item_key: measurementLabels.get(row.item_key) ?? row.item_key,
    })),
    benchmarks: document.benchmarks.map(row => ({
      ...row, state: row.state === "active" ? say("Active", "有效") : row.state,
      measurement_snapshot: Object.fromEntries(Object.entries(row.measurement_snapshot)
        .map(([k, v]) => [measurementLabels.get(k) ?? k, v])),
    })),
    benchmark_callout_events: document.benchmark_callout_events.map(row => ({
      ...row, event_type: row.event_type === "benchmark_callout" ? say("Benchmark retrieval", "确认样调用") : row.event_type,
      note: row.note === "Sample demonstration callout verification"
        ? say("Illustrative retrieval check", "演示调用核验") : row.note,
    })),
    photos: document.photos.map(row => ({
      ...row, purpose: say("Illustrative photo reference only", "照片索引示意，非实拍"),
      point_label: captions.get(row.capture_key) ?? row.point_label,
    })),
    videos: document.videos.map(row => ({
      ...row, purpose: say("Illustrative reference only", "索引示意，非实录"),
      point_label: captions.get(row.capture_key) ?? row.point_label,
    })),
  };
  return { document: localized, source_document_hash: sha256Canonical(localized) };
}

export async function seedAndRenderPublicSampleReportsIsolated(actor: Actor) {
  guard(process.env.NODE_ENV==="test"&&process.env.QCW_DEMO==="1","FORBIDDEN",
    "Direct test fixtures are available only to the isolated test harness.",403);
  const prep = await transaction(async (db) => {
    await requireStaffPermission(db, actor, "report.templates_publish");
    const templates = new Map<ServiceSampleKind, TemplateRenderSnapshot>();
    for (const kind of SERVICE_SAMPLE_KINDS) {
      templates.set(kind, await resolveTemplateSnapshotForSample(db, kind));
    }
    const existingActive = (
      await db.query<{
        id: string;
        sample_code: string;
        service_kind: ServiceSampleKind;
        locale: ReportLocale;
        source_document_hash: string;
        renderer_version: string;
        pdf_sha256: string;
        online_html_sha256: string;
        pdf_page_count: number;
      }>(
        `SELECT id, sample_code, service_kind, locale, source_document_hash, renderer_version,
                pdf_sha256, online_html_sha256, pdf_page_count
         FROM public_sample_report_catalog WHERE status = 'active'`,
      )
    ).rows;
    const writeStorage = await resolveRenderWriteStorage(db);
    return { templates, existingActive, writeStorage };
  });

  const BADGE_EN = "TEST SAMPLE / NON-COMMERCIAL DEMO";
  const BADGE_ZH = "公开测试样例 · 仅作展示用途（非真实客户报告）";

  interface RenderedSampleItem {
    sample_code: string;
    service_kind: ServiceSampleKind;
    locale: ReportLocale;
    template_version_ref: string;
    source_document_hash: string;
    html_object_id: string;
    html_key: string;
    html_bytes: Buffer;
    html_sha256: string;
    html_version_id: string | null;
    pdf_object_id: string;
    pdf_key: string;
    pdf_bytes: Buffer;
    pdf_sha256: string;
    pdf_page_count: number;
    pdf_version_id: string | null;
    changed: boolean;
  }

  const preparedItems: RenderedSampleItem[] = [];
  const uploadedKeys: string[] = [];
  const provider = prep.writeStorage.provider;

  try {
    for (const kind of SERVICE_SAMPLE_KINDS) {
      const tpl = prep.templates.get(kind)!;
      const { sampleBaseCode, facts } = buildSampleFactsForKind(kind);
      const factHash = sha256Hex(canonicalJson(facts));

      for (const locale of REQUESTABLE_LOCALES) {
        const localeSuffix = locale === "zh-CN" ? "ZH" : "EN";
        const sampleCode = `${sampleBaseCode}-${localeSuffix}`;
        const badgeText = locale === "zh-CN" ? BADGE_ZH : BADGE_EN;

        const { document, source_document_hash } = buildSyntheticReportDocument({
          template: tpl,
          locale,
          facts,
          factVersionId: null,
          factVersion: 1,
          factHash,
          isTestSample: true,
          sampleBadge: badgeText,
        });

        const existing = prep.existingActive.find(
          (row) => row.service_kind === kind && row.locale === locale,
        );
        if (
          existing &&
          existing.source_document_hash === source_document_hash &&
          existing.renderer_version === REPORT_RENDERER_VERSION
        ) {
          preparedItems.push({
            sample_code: existing.sample_code,
            service_kind: kind,
            locale,
            template_version_ref: tpl.semantic_version,
            source_document_hash,
            html_object_id: "",
            html_key: "",
            html_bytes: Buffer.alloc(0),
            html_sha256: existing.online_html_sha256,
            html_version_id: null,
            pdf_object_id: "",
            pdf_key: "",
            pdf_bytes: Buffer.alloc(0),
            pdf_sha256: existing.pdf_sha256,
            pdf_page_count: existing.pdf_page_count,
            pdf_version_id: null,
            changed: false,
          });
          continue;
        }

        const htmlRes = renderReportHtml(document, source_document_hash);
        const pdfRes = await renderReportPdf(document, source_document_hash);
        guard(pdfRes.bytes.subarray(0, 5).toString("ascii") === "%PDF-", "RENDER_INVALID_PDF", "Sample PDF invalid.", 500);

        const htmlObjId = uuid();
        const pdfObjId = uuid();
        const htmlKey = `public-samples/${sampleCode}/${htmlObjId}.html`;
        const pdfKey = `public-samples/${sampleCode}/${pdfObjId}.pdf`;

        let htmlVer: string | null = null;
        let pdfVer: string | null = null;
        if (provider) {
          const putHtml = await provider.putObject(htmlKey, new Uint8Array(htmlRes.buffer), "text/html");
          uploadedKeys.push(htmlKey);
          htmlVer = putHtml.versionId;

          const putPdf = await provider.putObject(pdfKey, new Uint8Array(pdfRes.bytes), "application/pdf");
          uploadedKeys.push(pdfKey);
          pdfVer = putPdf.versionId;
        }

        preparedItems.push({
          sample_code: `${sampleCode}-V${Date.now().toString(36).toUpperCase()}`.slice(0, 58),
          service_kind: kind,
          locale,
          template_version_ref: tpl.semantic_version,
          source_document_hash,
          html_object_id: htmlObjId,
          html_key: htmlKey,
          html_bytes: htmlRes.buffer,
          html_sha256: htmlRes.sha256,
          html_version_id: htmlVer,
          pdf_object_id: pdfObjId,
          pdf_key: pdfKey,
          pdf_bytes: pdfRes.bytes,
          pdf_sha256: pdfRes.sha256,
          pdf_page_count: pdfRes.page_count,
          pdf_version_id: pdfVer,
          changed: true,
        });
      }
    }

    const saved = await transaction(async (db) => {
      for(const kind of SERVICE_SAMPLE_KINDS)await lock(db,"public-sample:"+kind);
      guard(!(await db.query(`SELECT 1 FROM public_report_candidates
        UNION ALL SELECT 1 FROM public_sample_report_catalog WHERE status<>'active' LIMIT 1`)).rowCount,
        "SAMPLE_CHANGED","Managed examples cannot be replaced by test fixtures.",409);
      for (const item of preparedItems) {
        if (!item.changed) continue;

        if (!provider) {
          await db.query(`INSERT INTO private_files(key, data, mime) VALUES ($1, $2, $3)`, [
            item.html_key,
            item.html_bytes,
            "text/html",
          ]);
          await db.query(`INSERT INTO private_files(key, data, mime) VALUES ($1, $2, $3)`, [
            item.pdf_key,
            item.pdf_bytes,
            "application/pdf",
          ]);
        }

        const providerKey = provider ? provider.providerKey : "local_private";
        const bucket = provider ? provider.bucket : "qcw-reports";
        const instanceId = prep.writeStorage.instance?.id ?? null;

        await db.query(
          `INSERT INTO storage_objects (
             id, storage_provider_key, bucket, object_key, object_version_id, org_id, owner_user_id,
             purpose, visibility, declared_mime, detected_mime, size_bytes,
             expected_sha256, verified_sha256, status, is_immutable, variant_kind,
             created_by, verified_at, storage_instance_id
           ) VALUES (
             $1, $2, $3, $4, $5, NULL, NULL,
             'public_sample_report', 'public_asset', 'text/html', 'text/html', $6,
             $7, $7, 'ready', true, 'export',
             $8, now(), $9
           )`,
          [
            item.html_object_id,
            providerKey,
            bucket,
            item.html_key,
            item.html_version_id,
            item.html_bytes.length,
            item.html_sha256,
            actor.id,
            instanceId,
          ],
        );

        await db.query(
          `INSERT INTO storage_objects (
             id, storage_provider_key, bucket, object_key, object_version_id, org_id, owner_user_id,
             purpose, visibility, declared_mime, detected_mime, size_bytes,
             expected_sha256, verified_sha256, status, is_immutable, variant_kind,
             created_by, verified_at, storage_instance_id
           ) VALUES (
             $1, $2, $3, $4, $5, NULL, NULL,
             'public_sample_report', 'public_asset', 'application/pdf', 'application/pdf', $6,
             $7, $7, 'ready', true, 'report_pdf',
             $8, now(), $9
           )`,
          [
            item.pdf_object_id,
            providerKey,
            bucket,
            item.pdf_key,
            item.pdf_version_id,
            item.pdf_bytes.length,
            item.pdf_sha256,
            actor.id,
            instanceId,
          ],
        );

        await db.query(
          `UPDATE public_sample_report_catalog
           SET status = 'superseded', superseded_at = now()
           WHERE service_kind = $1 AND locale = $2 AND status = 'active'`,
          [item.service_kind, item.locale],
        );

        await db.query(
          `INSERT INTO public_sample_report_catalog (
             sample_code, service_kind, locale, category_code, is_test_sample,
             sample_badge_en, sample_badge_zh, template_version_ref, source_document_hash,
             online_html_object_id, online_html_sha256, pdf_object_id, pdf_sha256,
             pdf_page_count, renderer_version, status, seeded_by
           ) VALUES (
             $1, $2, $3, 'apparel', true,
             $4, $5, $6, $7,
             $8, $9, $10, $11,
             $12, $13, 'active', $14
           )`,
          [
            item.sample_code,
            item.service_kind,
            item.locale,
            BADGE_EN,
            BADGE_ZH,
            item.template_version_ref,
            item.source_document_hash,
            item.html_object_id,
            item.html_sha256,
            item.pdf_object_id,
            item.pdf_sha256,
            item.pdf_page_count,
            REPORT_RENDERER_VERSION,
            actor.id,
          ],
        );
      }

      await audit(db, actor, "seed_public_sample_reports", "public_sample_report_catalog", null, {
        count: preparedItems.length,
        updated_count: preparedItems.filter((i) => i.changed).length,
      });

      return listPublicSampleReports(db);
    });

    return { items: saved };
  } catch (err) {
    if (provider && uploadedKeys.length > 0) {
      for (const k of uploadedKeys) {
        await provider.deleteObject(k).catch(() => undefined);
      }
    }
    throw err;
  }
}

export async function listPublicSampleReports(db: DB) {
  const rows = (
    await db.query<{
      id: string;
      sample_code: string;
      service_kind: ServiceSampleKind;
      locale: ReportLocale;
      category_code: string;
      is_test_sample: boolean;
      sample_badge_en: string;
      sample_badge_zh: string;
      template_version_ref: string;
      source_document_hash: string;
      online_html_sha256: string;
      pdf_sha256: string;
      pdf_page_count: number;
      renderer_version: string;
      seeded_at: string;
    }>(
      `SELECT id, sample_code, service_kind, locale, category_code, is_test_sample,
              sample_badge_en, sample_badge_zh, template_version_ref, source_document_hash,
              online_html_sha256, pdf_sha256, pdf_page_count, renderer_version, seeded_at
       FROM public_sample_report_catalog
       WHERE status = 'active'
       ORDER BY service_kind ASC, locale ASC`,
    )
  ).rows;

  return rows.map((r) => ({
    ...r,
    online_html_url: `/api/v1/public/sample-reports/${encodeURIComponent(r.sample_code)}/file?format=html`,
    pdf_url: `/api/v1/public/sample-reports/${encodeURIComponent(r.sample_code)}/file?format=pdf`,
  }));
}

export async function downloadPublicSampleReportFileIsolated(
  sampleCode: string,
  formatRaw?: string | null,
) {
  const code = sampleCode.trim().toUpperCase();
  const artifactKind = normalizeArtifactFormat(formatRaw);

  const prep = await transaction(async (db): Promise<{
    sample_code: string;
    expectedSha256: string;
    readPlan: StorageObjectReadPlan;
  }> => {
    const row = (
      await db.query<{
        sample_code: string;
        online_html_object_id: string;
        online_html_sha256: string;
        pdf_object_id: string;
        pdf_sha256: string;
      }>(
        `SELECT sample_code, online_html_object_id, online_html_sha256, pdf_object_id, pdf_sha256
         FROM public_sample_report_catalog
         WHERE sample_code = $1 AND status='active' AND is_test_sample`,
        [code],
      )
    ).rows[0];
    guard(row, "NOT_FOUND", "Public sample report not found.", 404);

    const objectId = artifactKind === "pdf" ? row.pdf_object_id : row.online_html_object_id;
    const expectedSha256 = artifactKind === "pdf" ? row.pdf_sha256 : row.online_html_sha256;
    const readPlan = await prepareStorageObjectReadPlan(db, objectId);
    return { sample_code: row.sample_code, expectedSha256, readPlan };
  });

  const fetched = await fetchAndVerifyStorageObjectBytesOutOfTx(prep.readPlan, {
    expectedSha256: prep.expectedSha256,
    artifactKind,
  });

  // A withdrawal or replacement can occur during the external object read.
  await transaction(async db=>{
    const valid=await db.query(`SELECT 1 FROM public_sample_report_catalog WHERE sample_code=$1
        AND status='active' AND is_test_sample
        AND CASE WHEN $2='pdf' THEN pdf_sha256 ELSE online_html_sha256 END=$3`,
      [code,artifactKind,fetched.sha256]);
    guard(valid.rowCount,"NOT_FOUND","Public sample report not found.",404);
  });
  const ext = artifactKind === "pdf" ? "pdf" : "html";
  return {
    bytes: fetched.data,
    sha256: fetched.sha256,
    content_type: artifactKind === "pdf" ? "application/pdf" : "text/html; charset=utf-8",
    filename: `${safeFilenameToken(prep.sample_code)}.${ext}`,
  };
}
