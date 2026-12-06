import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, uuid, type Actor } from "./common";
import { assertAllowedWording } from "./inspection";
import { requireStaffPermission } from "./rbac-admin";
import { sha256Canonical } from "./report-facts";

export const REPORT_TEMPLATE_KINDS = [
  "product_inspection",
  "sample_comparison",
  "golden_sample_matching",
  "measurement_supplement",
  "reinspection_revision",
] as const;

export type ReportTemplateKind = (typeof REPORT_TEMPLATE_KINDS)[number];

export const DISPLAY_CONDITIONS = [
  "always",
  "has_measurements",
  "has_tolerances",
  "has_defects",
  "has_photos",
  "has_videos",
  "has_packaging_module",
  "has_uninspected_items",
  "has_comparison_diffs",
  "has_benchmark",
  "is_revision",
] as const;

export type SectionDisplayCondition = (typeof DISPLAY_CONDITIONS)[number];

const UNSAFE_SCRIPT_RE = /<\s*script\b|javascript:|on[a-z]+\s*=|<\s*iframe\b|\bselect\s+.+\s+from\b|\bdrop\s+table\b/i;

function assertSafeTemplateText(...values: (string | null | undefined)[]) {
  for (const raw of values) {
    if (!raw) continue;
    guard(
      !UNSAFE_SCRIPT_RE.test(raw),
      "REPORT_TEMPLATE_UNSAFE_CONTENT",
      "Report template configuration cannot contain scripts, event handlers, or raw SQL.",
      422,
    );
    assertAllowedWording(raw);
  }
}

export const pageConfigSchema = z.object({
  page_size: z.literal("A4").default("A4"),
  orientation: z.enum(["portrait", "landscape"]).default("portrait"),
  margin_pt: z.object({
    top: z.number().min(24).max(72).default(42),
    right: z.number().min(24).max(72).default(40),
    bottom: z.number().min(24).max(72).default(44),
    left: z.number().min(24).max(72).default(40),
  }).default({ top: 42, right: 40, bottom: 44, left: 40 }),
  brand_primary_hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#0F2942"),
  brand_accent_hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#0E7490"),
  show_wordmark: z.boolean().default(true),
  show_qr_verification: z.boolean().default(true),
  watermark_text: z.string().trim().max(80).optional().nullable(),
  photo_columns: z.number().int().min(1).max(4).default(2),
  evidence_density: z.enum(["compact", "standard", "detailed"]).default("standard"),
  header_text_en: z.string().trim().max(120).default("QC Warehouse · Independent Physical Inspection"),
  header_text_zh: z.string().trim().max(120).default("QC Warehouse · 独立实物检测报告"),
  footer_text_en: z.string().trim().max(160).default("Findings apply strictly to the physical samples received and inspected."),
  footer_text_zh: z.string().trim().max(160).default("本报告仅对实际收仓并完成检测的实物样品负责。"),
}).strict();

export const sectionConfigSchema = z.object({
  key: z.string().trim().min(2).max(60).regex(/^[a-z0-9_]+$/),
  title_en: z.string().trim().min(2).max(120),
  title_zh: z.string().trim().min(2).max(120),
  enabled: z.boolean().default(true),
  display_condition: z.enum(DISPLAY_CONDITIONS).default("always"),
  columns: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  photo_layout: z.enum(["grid_2", "grid_3", "side_by_side", "single"]).optional(),
}).strict();

export const localeCopySchema = z.object({
  report_title: z.string().trim().min(2).max(120),
  subtitle: z.string().trim().max(200).default(""),
  scope_notice: z.string().trim().min(4).max(500),
  no_tolerance_notice: z.string().trim().min(4).max(300),
  uninspected_notice: z.string().trim().min(4).max(400),
  signoff_label: z.string().trim().min(2).max(120),
  not_inspected_items: z.array(z.string().trim().min(2).max(160)).min(1).max(20),
}).strict();

export const copyBundleSchema = z.object({
  "en-US": localeCopySchema.optional(),
  "zh-CN": localeCopySchema.optional(),
}).strict();

export type PageConfig = z.infer<typeof pageConfigSchema>;
export type SectionConfig = z.infer<typeof sectionConfigSchema>;
export type CopyBundle = z.infer<typeof copyBundleSchema>;

export const createTemplateInputSchema = z.object({
  template_code: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{2,60}$/),
  template_kind: z.enum(REPORT_TEMPLATE_KINDS),
  name_en: z.string().trim().min(2).max(120),
  name_zh: z.string().trim().min(2).max(120),
  category_scope: z.string().trim().min(1).max(80).default("all"),
  supported_locales: z.array(z.enum(["en-US", "zh-CN"])).min(1).max(2).default(["en-US", "zh-CN"]),
  semantic_version: z.string().trim().min(3).max(80).optional(),
  page_config: pageConfigSchema,
  sections_config: z.array(sectionConfigSchema).min(2).max(24),
  copy_bundle: copyBundleSchema,
  change_summary: z.string().trim().max(500).optional(),
}).strict();

export const saveDraftVersionInputSchema = z.object({
  semantic_version: z.string().trim().min(3).max(80).optional(),
  page_config: pageConfigSchema,
  sections_config: z.array(sectionConfigSchema).min(2).max(24),
  copy_bundle: copyBundleSchema,
  change_summary: z.string().trim().max(500).optional(),
}).strict();

const DEFAULT_NOT_INSPECTED_EN = [
  "Fiber content or fabric composition",
  "Wash durability, shrinkage, or colorfastness testing",
  "Regulatory compliance or intellectual property verification",
  "Uninspected bulk inventory outside the received sample scope",
];

const DEFAULT_NOT_INSPECTED_ZH = [
  "纤维成分或化学实验室理化指标",
  "水洗色牢度、缩水率或耐磨耐起球实验",
  "法规合规认证或品牌真伪鉴定",
  "未入仓或未列入本次抽检范围的大货批次质量",
];

export const MANDATORY_SECTIONS_BY_KIND: Record<
  ReportTemplateKind,
  ReadonlyArray<{ key: string; allowedConditions: readonly SectionDisplayCondition[] }>
> = {
  product_inspection: [
    { key: "identification", allowedConditions: ["always"] },
    { key: "summary", allowedConditions: ["always"] },
    { key: "scope_and_uninspected", allowedConditions: ["has_uninspected_items", "always"] },
    { key: "defects_d01", allowedConditions: ["has_defects", "always"] },
    { key: "photo_evidence", allowedConditions: ["has_photos", "always"] },
    { key: "exclusions_and_signoff", allowedConditions: ["always"] },
  ],
  sample_comparison: [
    { key: "identification", allowedConditions: ["always"] },
    { key: "summary", allowedConditions: ["always"] },
    { key: "comparison_matrix", allowedConditions: ["has_comparison_diffs", "always"] },
    { key: "defects_d01", allowedConditions: ["has_defects", "always"] },
    { key: "photo_evidence", allowedConditions: ["has_photos", "always"] },
    { key: "exclusions_and_signoff", allowedConditions: ["always"] },
  ],
  golden_sample_matching: [
    { key: "identification", allowedConditions: ["always"] },
    { key: "benchmark_reference", allowedConditions: ["has_benchmark", "always"] },
    { key: "summary", allowedConditions: ["always"] },
    { key: "defects_d01", allowedConditions: ["has_defects", "always"] },
    { key: "photo_evidence", allowedConditions: ["has_photos", "always"] },
    { key: "exclusions_and_signoff", allowedConditions: ["always"] },
  ],
  measurement_supplement: [
    { key: "identification", allowedConditions: ["always"] },
    { key: "item_measurements", allowedConditions: ["has_measurements", "always"] },
    { key: "exclusions_and_signoff", allowedConditions: ["always"] },
  ],
  reinspection_revision: [
    { key: "identification", allowedConditions: ["always"] },
    { key: "summary", allowedConditions: ["always"] },
    { key: "defects_d01", allowedConditions: ["has_defects", "always"] },
    { key: "photo_evidence", allowedConditions: ["has_photos", "always"] },
    { key: "exclusions_and_signoff", allowedConditions: ["always"] },
  ],
};

function validateTemplatePayload(
  templateKind: ReportTemplateKind,
  supportedLocales: readonly string[],
  pageConfig: PageConfig,
  sectionsConfig: SectionConfig[],
  copyBundle: CopyBundle,
) {
  const seenKeys = new Set<string>();
  const sectionByKey = new Map<string, SectionConfig>();
  for (const sec of sectionsConfig) {
    guard(!seenKeys.has(sec.key), "REPORT_TEMPLATE_DUPLICATE_SECTION", `Duplicate section key '${sec.key}'.`, 422);
    seenKeys.add(sec.key);
    sectionByKey.set(sec.key, sec);
    assertSafeTemplateText(sec.title_en, sec.title_zh);
  }
  assertSafeTemplateText(
    pageConfig.watermark_text,
    pageConfig.header_text_en,
    pageConfig.header_text_zh,
    pageConfig.footer_text_en,
    pageConfig.footer_text_zh,
  );
  for (const loc of supportedLocales) {
    const entry = copyBundle[loc as "en-US" | "zh-CN"];
    guard(
      Boolean(entry),
      "REPORT_TEMPLATE_LOCALE_COPY_MISSING",
      `Template copy bundle is missing required locale '${loc}'.`,
      422,
    );
    assertSafeTemplateText(
      entry!.report_title,
      entry!.subtitle,
      entry!.scope_notice,
      entry!.no_tolerance_notice,
      entry!.uninspected_notice,
      entry!.signoff_label,
      ...entry!.not_inspected_items,
    );
  }
  const mandatory = MANDATORY_SECTIONS_BY_KIND[templateKind] ?? [];
  for (const reqSec of mandatory) {
    const found = sectionByKey.get(reqSec.key);
    guard(
      Boolean(found && found.enabled && reqSec.allowedConditions.includes(found.display_condition)),
      "REPORT_TEMPLATE_MANDATORY_SECTION_LOCKED",
      `Mandatory section '${reqSec.key}' for '${templateKind}' must remain present, enabled, and unobscured.`,
      422,
    );
  }
}

export interface DefaultTemplateSeedSpec {
  template_code: string;
  template_kind: ReportTemplateKind;
  name_en: string;
  name_zh: string;
  category_scope: string;
  supported_locales: ("en-US" | "zh-CN")[];
  page_config: PageConfig;
  sections_config: SectionConfig[];
  copy_bundle: CopyBundle;
}

export function getDefaultReportTemplateSpecs(): DefaultTemplateSeedSpec[] {
  const basePage = pageConfigSchema.parse({});
  return [
    {
      template_code: "tpl-product-inspection",
      template_kind: "product_inspection",
      name_en: "Product Inspection Report",
      name_zh: "标准逐件商品质检报告",
      category_scope: "all",
      supported_locales: ["en-US", "zh-CN"],
      page_config: basePage,
      sections_config: [
        { key: "identification", title_en: "Report Identification", title_zh: "报告识别信息", enabled: true, display_condition: "always" },
        { key: "summary", title_en: "Inspection Summary", title_zh: "检测摘要", enabled: true, display_condition: "always" },
        { key: "scope_and_uninspected", title_en: "Uninspected Custody Items", title_zh: "在库未检实物隔离说明", enabled: true, display_condition: "has_uninspected_items" },
        { key: "item_measurements", title_en: "Dimensional Measurements", title_zh: "尺寸与物理实测记录", enabled: true, display_condition: "has_measurements", columns: ["sample", "point", "actual", "unit", "spec", "deviation"] },
        { key: "tolerance_summary", title_en: "Customer Tolerance Evaluation", title_zh: "客户公差核对摘要", enabled: true, display_condition: "has_tolerances" },
        { key: "visual_workmanship", title_en: "Visual & Workmanship Observations", title_zh: "外观与工艺观察记录", enabled: true, display_condition: "always" },
        { key: "defects_d01", title_en: "Recorded Defects (D01+)", title_zh: "已登记缺陷清单（D01+）", enabled: true, display_condition: "has_defects" },
        { key: "packaging_check", title_en: "Packaging & Labeling Check", title_zh: "包装与标识核查", enabled: true, display_condition: "has_packaging_module" },
        { key: "photo_evidence", title_en: "Photographic Evidence Index", title_zh: "原件与标注照片证据索引", enabled: true, display_condition: "has_photos", photo_layout: "grid_2" },
        { key: "video_links", title_en: "Video Evidence References", title_zh: "视频证据索引", enabled: true, display_condition: "has_videos" },
        { key: "exclusions_and_signoff", title_en: "Inspection Limitations & Verification", title_zh: "检测边界声明与核验信息", enabled: true, display_condition: "always" },
      ],
      copy_bundle: {
        "en-US": {
          report_title: "Product Inspection Report",
          subtitle: "Item-level physical measurement and workmanship record",
          scope_notice: "Findings apply strictly to the received physical items and commissioned inspection modules listed below.",
          no_tolerance_notice: "No customer tolerance specification was supplied; actual measurements are recorded without pass/fail rate.",
          uninspected_notice: "Additional physical units remain in warehouse custody outside the commissioned inspection sample.",
          signoff_label: "Independent QA Review & Report Verification",
          not_inspected_items: DEFAULT_NOT_INSPECTED_EN,
        },
        "zh-CN": {
          report_title: "标准商品质检报告",
          subtitle: "逐件实物尺寸测量与外观工艺客观记录",
          scope_notice: "本报告结果仅适用于本次实际入仓并完成委托模块的实物样品。",
          no_tolerance_notice: "客户未提供尺码公差标准，本表仅如实记录实测读数，不输出尺寸合格率。",
          uninspected_notice: "同批尚有未列入本次检测范围的在库实物，已与已检样品隔离列示。",
          signoff_label: "独立 QA 复核与报告验真信息",
          not_inspected_items: DEFAULT_NOT_INSPECTED_ZH,
        },
      },
    },
    {
      template_code: "tpl-sample-comparison",
      template_kind: "sample_comparison",
      name_en: "Sample Comparison Report",
      name_zh: "多样品横向对比报告",
      category_scope: "all",
      supported_locales: ["en-US", "zh-CN"],
      page_config: { ...basePage, photo_columns: 3 },
      sections_config: [
        { key: "identification", title_en: "Report Identification", title_zh: "报告识别信息", enabled: true, display_condition: "always" },
        { key: "summary", title_en: "Comparison Scope & Group Summary", title_zh: "对比组范围与摘要", enabled: true, display_condition: "always" },
        { key: "comparison_matrix", title_en: "Side-by-Side Measurement Matrix", title_zh: "并列尺寸测量对比矩阵", enabled: true, display_condition: "has_comparison_diffs", columns: ["point", "samples", "max_minus_min", "unit"] },
        { key: "tolerance_summary", title_en: "Customer Tolerance Evaluation", title_zh: "客户公差核对摘要", enabled: true, display_condition: "has_tolerances" },
        { key: "visual_workmanship", title_en: "Objective Visual Observations", title_zh: "外观与工艺客观对照", enabled: true, display_condition: "always" },
        { key: "defects_d01", title_en: "Recorded Defects by Sample (D01+)", title_zh: "逐样缺陷清单（D01+）", enabled: true, display_condition: "has_defects" },
        { key: "photo_evidence", title_en: "Side-by-Side Photographic Evidence", title_zh: "同条件并列实拍证据", enabled: true, display_condition: "has_photos", photo_layout: "side_by_side" },
        { key: "video_links", title_en: "Video Evidence References", title_zh: "视频证据索引", enabled: true, display_condition: "has_videos" },
        { key: "exclusions_and_signoff", title_en: "Comparison Boundaries & Verification", title_zh: "对比范围声明与核验信息", enabled: true, display_condition: "always" },
      ],
      copy_bundle: {
        "en-US": {
          report_title: "Sample Comparison Report",
          subtitle: "Objective side-by-side comparison of received samples under identical conditions",
          scope_notice: "Comparison measurements are reported objectively without subjective supplier ranking or commercial recommendation.",
          no_tolerance_notice: "No customer tolerance specification was supplied; only inter-sample differences (max minus min) are shown.",
          uninspected_notice: "Uninspected items in custody are excluded from the comparison matrix.",
          signoff_label: "Independent QA Review & Report Verification",
          not_inspected_items: DEFAULT_NOT_INSPECTED_EN,
        },
        "zh-CN": {
          report_title: "多样品横向对比报告",
          subtitle: "同条件实物并列测量与外观客观差异记录",
          scope_notice: "本报告仅客观呈现各样品间实测与外观差异，不作主观供应商优劣排序。",
          no_tolerance_notice: "客户未提供公差范围，仅列示各样品实测值及极差（最大值减最小值）。",
          uninspected_notice: "在库未检实物不纳入本次横向对比矩阵。",
          signoff_label: "独立 QA 复核与报告验真信息",
          not_inspected_items: DEFAULT_NOT_INSPECTED_ZH,
        },
      },
    },
    {
      template_code: "tpl-golden-sample-matching",
      template_kind: "golden_sample_matching",
      name_en: "Golden Sample Matching Report",
      name_zh: "确认样基准比对报告",
      category_scope: "all",
      supported_locales: ["en-US", "zh-CN"],
      page_config: basePage,
      sections_config: [
        { key: "identification", title_en: "Report Identification", title_zh: "报告识别信息", enabled: true, display_condition: "always" },
        { key: "benchmark_reference", title_en: "Sealed Golden Sample Reference", title_zh: "封存确认样基准版本信息", enabled: true, display_condition: "has_benchmark" },
        { key: "summary", title_en: "Matching Inspection Summary", title_zh: "比对检测摘要", enabled: true, display_condition: "always" },
        { key: "item_measurements", title_en: "Deviation vs. Golden Sample", title_zh: "相对确认样尺寸偏差记录", enabled: true, display_condition: "has_measurements" },
        { key: "tolerance_summary", title_en: "Customer Tolerance Evaluation", title_zh: "客户公差核对摘要", enabled: true, display_condition: "has_tolerances" },
        { key: "defects_d01", title_en: "Observed Deviations & Defects (D01+)", title_zh: "偏差与缺陷记录（D01+）", enabled: true, display_condition: "has_defects" },
        { key: "photo_evidence", title_en: "Benchmark Comparison Evidence", title_zh: "确认样对照照片证据", enabled: true, display_condition: "has_photos", photo_layout: "side_by_side" },
        { key: "video_links", title_en: "Video Evidence References", title_zh: "视频证据索引", enabled: true, display_condition: "has_videos" },
        { key: "exclusions_and_signoff", title_en: "Matching Limitations & Verification", title_zh: "比对边界声明与核验信息", enabled: true, display_condition: "always" },
      ],
      copy_bundle: {
        "en-US": {
          report_title: "Golden Sample Matching Report",
          subtitle: "Objective verification of received production samples against sealed benchmark reference",
          scope_notice: "Findings compare received physical samples strictly against the sealed golden sample version referenced above.",
          no_tolerance_notice: "No customer tolerance thresholds were supplied; numerical deviations against the benchmark are listed objectively.",
          uninspected_notice: "Uninspected custody units are separated from matched samples.",
          signoff_label: "Independent QA Review & Report Verification",
          not_inspected_items: DEFAULT_NOT_INSPECTED_EN,
        },
        "zh-CN": {
          report_title: "确认样基准比对报告",
          subtitle: "实收大货/复产样品与封存确认样客观比对记录",
          scope_notice: "本报告结果严格对照上述封存确认样版本与实收样品完成。",
          no_tolerance_notice: "客户未提供公差阈值，仅如实展示实测值与确认样之间的数值偏差。",
          uninspected_notice: "在库未检实物与本次比对样品分开列示。",
          signoff_label: "独立 QA 复核与报告验真信息",
          not_inspected_items: DEFAULT_NOT_INSPECTED_ZH,
        },
      },
    },
    {
      template_code: "tpl-measurement-supplement",
      template_kind: "measurement_supplement",
      name_en: "Measurement Data Appendix",
      name_zh: "专项测量数据附表",
      category_scope: "all",
      supported_locales: ["en-US", "zh-CN"],
      page_config: { ...basePage, orientation: "landscape", evidence_density: "compact" },
      sections_config: [
        { key: "identification", title_en: "Appendix Identification", title_zh: "附表识别信息", enabled: true, display_condition: "always" },
        { key: "item_measurements", title_en: "Full Point-by-Point Measurement Table", title_zh: "全点位逐件测量明细表", enabled: true, display_condition: "has_measurements", columns: ["sample", "point", "actual", "unit", "circumference", "spec", "deviation"] },
        { key: "comparison_matrix", title_en: "Inter-Sample Range Matrix", title_zh: "多样品极差统计表", enabled: true, display_condition: "has_comparison_diffs" },
        { key: "tolerance_summary", title_en: "Tolerance Summary", title_zh: "公差核对汇总", enabled: true, display_condition: "has_tolerances" },
        { key: "exclusions_and_signoff", title_en: "Measurement Method & Sign-off", title_zh: "测量条件说明与核验", enabled: true, display_condition: "always" },
      ],
      copy_bundle: {
        "en-US": {
          report_title: "Measurement Data Appendix",
          subtitle: "Extended tabular dimensional readings for large-batch physical inspection",
          scope_notice: "Measurements recorded on calibrated flat table; missing values are marked with '—' and never substituted with zero.",
          no_tolerance_notice: "No tolerance bands provided; raw calibrated readings only.",
          uninspected_notice: "Uninspected custody items are not included in measurement statistics.",
          signoff_label: "Measurement Verification",
          not_inspected_items: DEFAULT_NOT_INSPECTED_EN,
        },
        "zh-CN": {
          report_title: "专项测量数据附表",
          subtitle: "大批量实物全点位尺寸明细与复测记录",
          scope_notice: "所有尺寸均在标准平铺台面使用已校准量具实测，缺测项以“—”标示，绝不补零。",
          no_tolerance_notice: "未提供公差区间，仅保留校准实测数值。",
          uninspected_notice: "未检在库实物不计入测量统计。",
          signoff_label: "测量数据核验",
          not_inspected_items: DEFAULT_NOT_INSPECTED_ZH,
        },
      },
    },
    {
      template_code: "tpl-reinspection-revision",
      template_kind: "reinspection_revision",
      name_en: "Re-inspection & Revision Report",
      name_zh: "复检与修订报告",
      category_scope: "all",
      supported_locales: ["en-US", "zh-CN"],
      page_config: basePage,
      sections_config: [
        { key: "identification", title_en: "Revision Report Identification", title_zh: "修订报告识别信息", enabled: true, display_condition: "always" },
        { key: "summary", title_en: "Revision Reason & Updated Summary", title_zh: "修订说明与更新摘要", enabled: true, display_condition: "always" },
        { key: "item_measurements", title_en: "Re-measured Checkpoints", title_zh: "复测点位与最新读数", enabled: true, display_condition: "has_measurements" },
        { key: "defects_d01", title_en: "Updated Defect Findings (D01+)", title_zh: "更新后缺陷记录（D01+）", enabled: true, display_condition: "has_defects" },
        { key: "photo_evidence", title_en: "Supplemental & Re-inspection Evidence", title_zh: "复检与补充照片证据", enabled: true, display_condition: "has_photos", photo_layout: "grid_2" },
        { key: "exclusions_and_signoff", title_en: "Revision Boundaries & Verification", title_zh: "修订边界声明与核验信息", enabled: true, display_condition: "always" },
      ],
      copy_bundle: {
        "en-US": {
          report_title: "Re-inspection & Revision Report",
          subtitle: "Superseding report version with immutable historical audit trail",
          scope_notice: "This revision supersedes the prior published version while preserving the historical snapshot read-only.",
          no_tolerance_notice: "No customer tolerance thresholds were supplied; updated actual measurements are listed objectively.",
          uninspected_notice: "Uninspected items remain outside revision scope.",
          signoff_label: "Independent QA Revision Approval",
          not_inspected_items: DEFAULT_NOT_INSPECTED_EN,
        },
        "zh-CN": {
          report_title: "复检与修订报告",
          subtitle: "替代历史已发布版本并完整保留原版只读留痕",
          scope_notice: "本修订版替代原已发布版本，历史原版快照及原件哈希均保持不可变留存。",
          no_tolerance_notice: "未提供客户公差标准，仅客观列示复测后的实际读数。",
          uninspected_notice: "未检实物不在本次复检修订范围内。",
          signoff_label: "独立 QA 修订复核签发",
          not_inspected_items: DEFAULT_NOT_INSPECTED_ZH,
        },
      },
    },
  ];
}

export async function seedDefaultReportTemplates(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "report.templates_manage");
  await lock(db, "report_templates_seed");
  const specs = getDefaultReportTemplateSpecs();
  let created = 0;
  let existing = 0;
  const templates: Array<{ id: string; template_code: string; template_kind: string; version_id: string }> = [];

  for (const spec of specs) {
    const found = (await db.query<{ id: string; active_version_id: string | null }>(
      `select id, active_version_id from report_templates where template_code = $1`,
      [spec.template_code],
    )).rows[0];

    if (found) {
      existing++;
      const latestVer = (await db.query<{ id: string }>(
        `select id from report_template_versions where template_id = $1 order by version_no desc limit 1`,
        [found.id],
      )).rows[0];
      templates.push({
        id: found.id,
        template_code: spec.template_code,
        template_kind: spec.template_kind,
        version_id: found.active_version_id ?? latestVer?.id ?? "",
      });
      continue;
    }

    const templateId = uuid();
    const versionId = uuid();
    const semanticVersion = `${spec.template_code}@1.0.0`;
    const configHash = sha256Canonical({
      template_code: spec.template_code,
      template_kind: spec.template_kind,
      page_config: spec.page_config,
      sections_config: spec.sections_config,
      copy_bundle: spec.copy_bundle,
    });

    await db.query(
      `insert into report_templates(
        id, template_code, template_kind, name_en, name_zh, category_scope, supported_locales, status, created_by
      ) values ($1,$2,$3,$4,$5,$6,$7,'active',$8)`,
      [
        templateId,
        spec.template_code,
        spec.template_kind,
        spec.name_en,
        spec.name_zh,
        spec.category_scope,
        spec.supported_locales,
        actor.id,
      ],
    );

    // Seed baseline templates strictly as drafts so an independent reviewer must explicitly approve & publish (SoD).
    await db.query(
      `insert into report_template_versions(
        id, template_id, version_no, semantic_version, status,
        page_config, sections_config, copy_bundle, config_hash, change_summary, created_by
      ) values ($1,$2,1,$3,'draft',$4,$5,$6,$7,$8,$9)`,
      [
        versionId,
        templateId,
        semanticVersion,
        JSON.stringify(spec.page_config),
        JSON.stringify(spec.sections_config),
        JSON.stringify(spec.copy_bundle),
        configHash,
        "Initial baseline template seed (TASK-218 draft awaiting independent QA publish)",
        actor.id,
      ],
    );

    created++;
    templates.push({
      id: templateId,
      template_code: spec.template_code,
      template_kind: spec.template_kind,
      version_id: versionId,
    });
  }

  await db.query(
    `insert into report_template_seed_runs(seed_key, template_count, seeded_by)
     values ('pkg8_wave54_default_5_templates', $1, $2)
     on conflict (seed_key) do nothing`,
    [specs.length, actor.id],
  );
  await audit(db, actor, "seed_report_templates", "report_templates", null, { created, existing });
  return { created, existing, total: templates.length, templates };
}

export async function listReportTemplates(
  db: DB,
  actor: Actor,
  filters?: { template_kind?: string | null; status?: string | null },
) {
  await requireStaffPermission(db, actor, "report.templates_read");
  const { rows } = await db.query<Record<string, unknown>>(
    `select t.*,
       av.version_no as active_version_no,
       av.semantic_version as active_semantic_version,
       av.config_hash as active_config_hash,
       av.published_at as active_published_at,
       (select count(*)::int from report_template_versions v where v.template_id = t.id) as version_count,
       (select max(v.version_no)::int from report_template_versions v where v.template_id = t.id) as latest_version_no
     from report_templates t
     left join report_template_versions av on av.id = t.active_version_id
     where ($1::text is null or t.template_kind = $1)
       and ($2::text is null or t.status = $2)
     order by t.template_kind, t.template_code`,
    [filters?.template_kind ?? null, filters?.status ?? null],
  );
  return { templates: rows };
}

export async function getReportTemplateDetail(db: DB, actor: Actor, templateId: string) {
  await requireStaffPermission(db, actor, "report.templates_read");
  const template = await one<Record<string, unknown>>(
    db,
    `select * from report_templates where id = $1`,
    [templateId],
  );
  const versions = (await db.query<Record<string, unknown>>(
    `select v.*, cu.display_name as created_by_name, su.display_name as submitted_by_name, ru.display_name as reviewed_by_name
     from report_template_versions v
     left join users cu on cu.id = v.created_by
     left join users su on su.id = v.submitted_by
     left join users ru on ru.id = v.reviewed_by
     where v.template_id = $1
     order by v.version_no desc`,
    [templateId],
  )).rows;
  return { template, versions };
}

export async function createReportTemplate(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "report.templates_manage");
  const input = createTemplateInputSchema.parse(rawInput);
  assertSafeTemplateText(input.name_en, input.name_zh, input.change_summary);
  validateTemplatePayload(
    input.template_kind,
    input.supported_locales,
    input.page_config,
    input.sections_config,
    input.copy_bundle,
  );

  await lock(db, `report_template:${input.template_code}`);
  const dup = await db.query(`select 1 from report_templates where template_code = $1`, [input.template_code]);
  guard(!dup.rowCount, "REPORT_TEMPLATE_EXISTS", `Template code '${input.template_code}' already exists.`, 409);

  const templateId = uuid();
  const versionId = uuid();
  const semanticVersion = input.semantic_version ?? `${input.template_code}@1.0.0`;
  const configHash = sha256Canonical({
    template_code: input.template_code,
    template_kind: input.template_kind,
    page_config: input.page_config,
    sections_config: input.sections_config,
    copy_bundle: input.copy_bundle,
  });

  const template = await one<Record<string, unknown>>(
    db,
    `insert into report_templates(
      id, template_code, template_kind, name_en, name_zh, category_scope, supported_locales, status, created_by
    ) values ($1,$2,$3,$4,$5,$6,$7,'active',$8) returning *`,
    [
      templateId,
      input.template_code,
      input.template_kind,
      input.name_en,
      input.name_zh,
      input.category_scope,
      input.supported_locales,
      actor.id,
    ],
  );
  const version = await one<Record<string, unknown>>(
    db,
    `insert into report_template_versions(
      id, template_id, version_no, semantic_version, status,
      page_config, sections_config, copy_bundle, config_hash, change_summary, created_by
    ) values ($1,$2,1,$3,'draft',$4,$5,$6,$7,$8,$9) returning *`,
    [
      versionId,
      templateId,
      semanticVersion,
      JSON.stringify(input.page_config),
      JSON.stringify(input.sections_config),
      JSON.stringify(input.copy_bundle),
      configHash,
      input.change_summary ?? null,
      actor.id,
    ],
  );

  await audit(db, actor, "create_report_template", "report_templates", templateId, {
    template_code: input.template_code,
    template_kind: input.template_kind,
    version_id: versionId,
  });
  return { template, version };
}

export async function saveReportTemplateDraftVersion(
  db: DB,
  actor: Actor,
  templateId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.templates_manage");
  const input = saveDraftVersionInputSchema.parse(rawInput);
  assertSafeTemplateText(input.change_summary);

  await lock(db, `report_template_id:${templateId}`);
  const tpl = await one<{
    id: string;
    template_code: string;
    template_kind: ReportTemplateKind;
    supported_locales: string[];
    status: string;
  }>(db, `select id, template_code, template_kind, supported_locales, status from report_templates where id = $1 for update`, [templateId]);
  guard(tpl.status === "active", "REPORT_TEMPLATE_ARCHIVED", "Archived templates cannot create new draft versions.", 409);

  validateTemplatePayload(tpl.template_kind, tpl.supported_locales, input.page_config, input.sections_config, input.copy_bundle);
  const configHash = sha256Canonical({
    template_code: tpl.template_code,
    template_kind: tpl.template_kind,
    page_config: input.page_config,
    sections_config: input.sections_config,
    copy_bundle: input.copy_bundle,
  });

  const existingDraft = (await db.query<{ id: string; version_no: number; created_by: string }>(
    `select id, version_no, created_by from report_template_versions
     where template_id = $1 and status = 'draft'
     order by version_no desc limit 1 for update`,
    [templateId],
  )).rows[0];

  if (existingDraft && existingDraft.created_by === actor.id) {
    const updated = await one<Record<string, unknown>>(
      db,
      `update report_template_versions
       set semantic_version = coalesce($2, semantic_version),
           page_config = $3,
           sections_config = $4,
           copy_bundle = $5,
           config_hash = $6,
           change_summary = coalesce($7, change_summary),
           updated_at = now()
       where id = $1 returning *`,
      [
        existingDraft.id,
        input.semantic_version ?? null,
        JSON.stringify(input.page_config),
        JSON.stringify(input.sections_config),
        JSON.stringify(input.copy_bundle),
        configHash,
        input.change_summary ?? null,
      ],
    );
    await audit(db, actor, "update_report_template_draft", "report_template_versions", existingDraft.id, { config_hash: configHash });
    return { version: updated, created_new_version: false };
  }

  // Retire prior draft by a different author so created_by always reflects the true editor and DB SoD holds.
  if (existingDraft && existingDraft.created_by !== actor.id) {
    await db.query(
      `update report_template_versions
       set status = 'retired', retired_at = now(), updated_at = now()
       where id = $1`,
      [existingDraft.id],
    );
  }

  const nextNo = (await one<{ n: number }>(
    db,
    `select coalesce(max(version_no), 0)::int + 1 as n from report_template_versions where template_id = $1`,
    [templateId],
  )).n;
  const versionId = uuid();
  const semanticVersion = input.semantic_version ?? `${tpl.template_code}@${nextNo}.0.0`;
  const inserted = await one<Record<string, unknown>>(
    db,
    `insert into report_template_versions(
      id, template_id, version_no, semantic_version, status,
      page_config, sections_config, copy_bundle, config_hash, change_summary, created_by
    ) values ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9,$10) returning *`,
    [
      versionId,
      templateId,
      nextNo,
      semanticVersion,
      JSON.stringify(input.page_config),
      JSON.stringify(input.sections_config),
      JSON.stringify(input.copy_bundle),
      configHash,
      input.change_summary ?? null,
      actor.id,
    ],
  );
  await audit(db, actor, "create_report_template_version", "report_template_versions", versionId, { version_no: nextNo, config_hash: configHash });
  return { version: inserted, created_new_version: true };
}

export async function submitReportTemplateVersion(db: DB, actor: Actor, versionId: string) {
  await requireStaffPermission(db, actor, "report.templates_manage");
  const ver = await one<{ id: string; template_id: string; status: string }>(
    db,
    `select id, template_id, status from report_template_versions where id = $1 for update`,
    [versionId],
  );
  guard(ver.status === "draft", "REPORT_TEMPLATE_INVALID_STATE", "Only draft template versions can be submitted for review.", 409);

  const updated = await one<Record<string, unknown>>(
    db,
    `update report_template_versions
     set status = 'in_review', submitted_by = $2, submitted_at = now(), updated_at = now()
     where id = $1 returning *`,
    [versionId, actor.id],
  );
  await audit(db, actor, "submit_report_template_version", "report_template_versions", versionId);
  return { version: updated };
}

export async function publishReportTemplateVersion(db: DB, actor: Actor, versionId: string) {
  await requireStaffPermission(db, actor, "report.templates_publish");
  const ver = await one<{
    id: string;
    template_id: string;
    status: string;
    created_by: string;
    submitted_by: string | null;
    page_config: PageConfig;
    sections_config: SectionConfig[];
    copy_bundle: CopyBundle;
  }>(
    db,
    `select * from report_template_versions where id = $1 for update`,
    [versionId],
  );
  guard(ver.status === "in_review", "REPORT_TEMPLATE_INVALID_STATE", "Template version must be in_review before publishing.", 409);
  guard(
    ver.created_by !== actor.id && ver.submitted_by !== actor.id,
    "REPORT_TEMPLATE_SOD_VIOLATION",
    "Independent reviewer required: template author or submitter cannot publish their own template version.",
    403,
  );

  await lock(db, `report_template_id:${ver.template_id}`);
  const tpl = await one<{ id: string; template_kind: ReportTemplateKind; supported_locales: string[]; active_version_id: string | null }>(
    db,
    `select id, template_kind, supported_locales, active_version_id from report_templates where id = $1 for update`,
    [ver.template_id],
  );
  validateTemplatePayload(tpl.template_kind, tpl.supported_locales, ver.page_config, ver.sections_config, ver.copy_bundle);

  if (tpl.active_version_id && tpl.active_version_id !== versionId) {
    await db.query(
      `update report_template_versions set status = 'superseded', updated_at = now()
       where id = $1 and status = 'published'`,
      [tpl.active_version_id],
    );
  }

  const published = await one<Record<string, unknown>>(
    db,
    `update report_template_versions
     set status = 'published', reviewed_by = $2, published_at = now(), updated_at = now()
     where id = $1 returning *`,
    [versionId, actor.id],
  );
  await db.query(
    `update report_templates set active_version_id = $2, updated_at = now() where id = $1`,
    [ver.template_id, versionId],
  );
  await audit(db, actor, "publish_report_template_version", "report_template_versions", versionId, {
    template_id: ver.template_id,
    superseded_version_id: tpl.active_version_id,
  });
  return { version: published };
}

export async function rollbackReportTemplateVersion(
  db: DB,
  actor: Actor,
  templateId: string,
  targetVersionId: string,
) {
  await requireStaffPermission(db, actor, "report.templates_manage");
  await lock(db, `report_template_id:${templateId}`);
  const target = await one<{
    id: string;
    template_id: string;
    version_no: number;
    semantic_version: string;
    status: string;
    page_config: PageConfig;
    sections_config: SectionConfig[];
    copy_bundle: CopyBundle;
  }>(
    db,
    `select * from report_template_versions where id = $1 and template_id = $2`,
    [targetVersionId, templateId],
  );
  guard(
    target.status === "published" || target.status === "superseded",
    "REPORT_TEMPLATE_INVALID_STATE",
    "Rollback source must be a previously published template version.",
    409,
  );
  return saveReportTemplateDraftVersion(db, actor, templateId, {
    page_config: pageConfigSchema.parse(target.page_config),
    sections_config: z.array(sectionConfigSchema).parse(target.sections_config),
    copy_bundle: copyBundleSchema.parse(target.copy_bundle),
    change_summary: `Rollback draft cloned from v${target.version_no} (${target.semantic_version})`,
  });
}

export async function resolvePublishedReportTemplate(
  db: DB,
  templateKind: ReportTemplateKind,
  categoryScope = "all",
) {
  const row = (await db.query<{
    template_id: string;
    template_code: string;
    template_kind: ReportTemplateKind;
    name_en: string;
    name_zh: string;
    supported_locales: string[];
    version_id: string;
    version_no: number;
    semantic_version: string;
    page_config: PageConfig;
    sections_config: SectionConfig[];
    copy_bundle: CopyBundle;
    config_hash: string;
  }>(
    `select t.id as template_id, t.template_code, t.template_kind, t.name_en, t.name_zh, t.supported_locales,
       v.id as version_id, v.version_no, v.semantic_version, v.page_config, v.sections_config, v.copy_bundle, v.config_hash
     from report_templates t
     join report_template_versions v on v.id = t.active_version_id and v.status = 'published'
     where t.template_kind = $1 and t.status = 'active'
       and t.category_scope in ($2, 'all')
     order by case when t.category_scope = $2 then 0 else 1 end, t.created_at asc
     limit 1`,
    [templateKind, categoryScope],
  )).rows[0];
  return row ?? null;
}
