"use client";

import { useState } from "react";
import { AdminCapacitySlaPanel } from "./admin-capacity-sla";
import { AdminCostMarginPanel } from "./admin-cost-margin";
import { BilingualEntityPanel } from "./bilingual-editor";
import { useLocale } from "./i18n-client";
import { Action, ErrorBlock, Field, Form, Panel, request, Select, Table, Tag, text, useLoad } from "./ui";
import type { Actor } from "../packages/core/common";
import type { StructureQuestion } from "../packages/core/pricing-engine";

type Row = Record<string, any>;

const STATUS_TONE: Record<string, "green" | "yellow" | "blue" | "red" | "gray" | "outline"> = {
  published: "green",
  in_review: "blue",
  draft: "yellow",
  retired: "red",
};

const WORKED_TITLES: Record<string, [string, string]> = {
  ex1_single_l1_m01_m02: [
    "算例 1：1 件 L1 基础 + 5点测量 ($5+$12 = $17)",
    "Example 1: 1pc L1 Base + 5-point Measurement ($5+$12 = $17)",
  ],
  ex2_batch_50_partial_10m02_5m04: [
    "算例 2：50件基础 + 10件5点 + 5件面料 (50×5+10×12+5×7 = $405)",
    "Example 2: 50pc Base + 10pc 5-pt + 5pc Fabric (50×5+10×12+5×7 = $405)",
  ],
  ex3_compare_3_l1_full: [
    "算例 3：3件比较 + 全项模块 + 比较费 ($35 + 3×29 = $122)",
    "Example 3: 3pc Comparison + Full Modules + Compare Fee ($35 + 3×29 = $122)",
  ],
  ex4_golden_match_5_l1_same_ref: [
    "算例 4：同一确认样匹配5件 + 基础/5点 ($10 + 5×25 = $135)",
    "Example 4: Same Golden Sample 5pc Match + Base/5-pt ($10 + 5×25 = $135)",
  ],
};

const TRANSLATOR_ELIGIBLE_ROLES = new Set(["super_admin", "template_admin", "reviewer", "support"]);

function fmtMoney(cents: number, currency = "USD") {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}

function toDatetimeLocalValue(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function AdminPricingDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (cn: string, en: string) => (zh ? cn : en);
  const [deskTab, setDeskTab] = useState<"pricing" | "cost_margin" | "capacity_sla">("pricing");
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);

  const [draftMeta, setDraftMeta] = useState<Record<string, any> | null>(null);
  const [draftComplexity, setDraftComplexity] = useState<Record<string, any> | null>(null);
  const [draftModules, setDraftModules] = useState<Record<string, any> | null>(null);
  const [draftServiceRules, setDraftServiceRules] = useState<Record<string, any> | null>(null);
  const [presetCategory, setPresetCategory] = useState("");
  const [conditionalProductCode, setConditionalProductCode] = useState("");
  const [draftOrderRules, setDraftOrderRules] = useState<Record<string, any> | null>(null);
  const [draftPtOverrides, setDraftPtOverrides] = useState<Record<string, any> | null>(null);
  const [draftDiscountRules, setDraftDiscountRules] = useState<Row[] | null>(null);
  const [draftVolumeTiers, setDraftVolumeTiers] = useState<Row[] | null>(null);

  const [cloningBook, setCloningBook] = useState<Row | null>(null);
  const [batchDiffs, setBatchDiffs] = useState<Row[] | null>(null);
  const [batchPayload, setBatchPayload] = useState<Record<string, any> | null>(null);
  const [simResult, setSimResult] = useState<Row | null>(null);
  const [exportSnapshot, setExportSnapshot] = useState<Row | null>(null);
  const [diffBaseVer, setDiffBaseVer] = useState<string>("");
  const [diffTargetVer, setDiffTargetVer] = useState<string>("");
  const [banner, setBanner] = useState("");
  const [actionError, setActionError] = useState("");

  const overviewLoad = useLoad("/staff/admin/pricing/overview");
  const q = new URLSearchParams();
  if (statusFilter) q.set("status", statusFilter);
  if (search.trim()) q.set("search", search.trim());
  const listLoad = useLoad(`/staff/admin/pricing/books?${q.toString()}`);
  const detailLoad = useLoad(selectedId ? `/staff/admin/pricing/books/${selectedId}` : null);

  const canEdit = actor.roles.some((r) => r === "super_admin" || r === "finance");
  const canReview = actor.roles.some((r) => r === "super_admin" || r === "reviewer");
  const canTranslate = actor.roles.some((r) => TRANSLATOR_ELIGIBLE_ROLES.has(r));

  const overview = overviewLoad.data as Row | undefined;
  const books = ((listLoad.data as Row | undefined)?.books as Row[] | undefined) ?? [];
  const liveBookId = listLoad.data?.production_publication?.book_id;
  const detail = detailLoad.data as Row | undefined;
  const book = detail?.book as Row | undefined;
  const versions = (detail?.versions as Row[] | undefined) ?? [];
  const workedExamples = (detail?.worked_examples as Row[] | undefined) ?? [];

  const activeCurrency = String(draftMeta?.currency ?? book?.currency ?? "USD");
  const activeComplexity = draftComplexity ?? (book?.complexity_rates as Record<string, any> | undefined) ?? {};
  const activeModules = draftModules ?? (book?.module_rates as Record<string, any> | undefined) ?? {};
  const activeServiceRules = draftServiceRules ?? (book?.service_rules as Record<string, any> | undefined) ?? {};
  const categories: Array<{ slug: string; labels: Record<string, string> }> = overview?.categories ?? [];
  const currentPresetCategory = presetCategory || categories[0]?.slug || "";
  const categoryPresets: Record<string, Array<{ module_code: string; option_code: string }>> = activeServiceRules.standard_preset_by_category ?? {};
  const standardPreset = categoryPresets[currentPresetCategory] ?? overview?.default_standard_preset ?? [];
  const activePtOverrides = draftPtOverrides ?? (book?.product_type_overrides as Record<string, any> | undefined) ?? {};
  const conditionalProducts: Array<{ code: string; name_zh: string; name_en: string; questions: StructureQuestion[] }> =
    overview?.conditional_products ?? [];
  const conditionalProduct = conditionalProducts.find(product => product.code === conditionalProductCode) ?? conditionalProducts[0];
  const activeDiscountRules = draftDiscountRules ?? ((book?.discount_rules as Row[] | undefined) ?? []);
  const activeVolumeTiers = draftVolumeTiers ?? ((book?.volume_discount_tiers as Row[] | undefined) ?? []);
  const activeEffectiveFrom =
    draftOrderRules && "effective_from" in draftOrderRules
      ? (draftOrderRules.effective_from as string | null)
      : ((book?.effective_from as string | null) ?? null);

  const hasUnsaved = Boolean(
    draftMeta ||
      draftComplexity ||
      draftModules ||
      draftServiceRules ||
      draftOrderRules ||
      draftPtOverrides ||
      draftDiscountRules ||
      draftVolumeTiers,
  );

  function resetDrafts(clearContext = true) {
    setDraftMeta(null);
    setDraftComplexity(null);
    setDraftModules(null);
    setDraftServiceRules(null);
    setDraftOrderRules(null);
    setDraftPtOverrides(null);
    setDraftDiscountRules(null);
    setDraftVolumeTiers(null);
    setBatchDiffs(null);
    setBatchPayload(null);
    setActionError("");
    if (clearContext) {
      setSimResult(null);
      setCloningBook(null);
      setExportSnapshot(null);
      setDiffBaseVer("");
      setDiffTargetVer("");
    }
  }

  function reloadAll() {
    overviewLoad.reload();
    listLoad.reload();
    if (selectedId) detailLoad.reload();
  }

  async function saveBookDraft() {
    if (!book) return;
    setActionError("");
    try {
      const effectiveIso =
        activeEffectiveFrom && String(activeEffectiveFrom).trim()
          ? new Date(String(activeEffectiveFrom)).toISOString()
          : null;
      await request("/staff/admin/pricing/books", "POST", {
        id: book.id,
        code: book.code,
        name_zh: draftMeta?.name_zh ?? book.name_zh,
        name_en: draftMeta?.name_en ?? book.name_en,
        description_zh: draftMeta?.description_zh ?? book.description_zh ?? "",
        description_en: draftMeta?.description_en ?? book.description_en ?? "",
        currency: activeCurrency,
        rounding_mode: draftOrderRules?.rounding_mode ?? book.rounding_mode ?? "ceil",
        auto_volume_discount_enabled:
          draftOrderRules?.auto_volume_discount_enabled ?? Boolean(book.auto_volume_discount_enabled),
        volume_discount_justification:
          draftOrderRules && "volume_discount_justification" in draftOrderRules
            ? draftOrderRules.volume_discount_justification
            : (book.volume_discount_justification ?? null),
        minimum_order_cents: Number(draftOrderRules?.minimum_order_cents ?? book.minimum_order_cents ?? 0),
        order_fixed_fee_cents: Number(draftOrderRules?.order_fixed_fee_cents ?? book.order_fixed_fee_cents ?? 0),
        max_online_quantity: Number(draftOrderRules?.max_online_quantity ?? book.max_online_quantity ?? 300),
        max_online_total_cents: Number(draftOrderRules?.max_online_total_cents ?? book.max_online_total_cents ?? 5_000_000),
        quote_validity_hours: Number(draftOrderRules?.quote_validity_hours ?? book.quote_validity_hours ?? 72),
        effective_from: effectiveIso,
        complexity_rates: activeComplexity,
        module_rates: activeModules,
        service_rules: activeServiceRules,
        product_type_overrides: activePtOverrides,
        customer_overrides: book.customer_overrides ?? {},
        discount_rules: activeDiscountRules,
        volume_discount_tiers: activeVolumeTiers,
        commercial_policy_matrix: book.commercial_policy_matrix ?? {},
        note: "Saved via PAGE-M22 Unified Pricing Console",
      });
      resetDrafts();
      setBanner(copy("已保存统一价格簿修订草稿，等待非作者独立审核后生效", "Unified pricing book revision draft saved; awaiting independent non-author review."));
      reloadAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : copy("保存失败", "Save failed"));
    }
  }

  const verA = versions.find((v) => String(v.version) === diffBaseVer);
  const verB = versions.find((v) => String(v.version) === diffTargetVer);
  const versionDiffRows: Row[] = (() => {
    if (!verA || !verB) return [];
    const sA = (verA.effective_snapshot ?? {}) as Row;
    const sB = (verB.effective_snapshot ?? {}) as Row;
    const rows: Row[] = [];
    for (const lvl of ["L1", "L2", "L3", "L4", "L5"]) {
      const a = sA.complexity_rates?.[lvl]?.unit_cents ?? null;
      const b = sB.complexity_rates?.[lvl]?.unit_cents ?? null;
      if (a !== b) rows.push({ key: `complexity:${lvl}`, a: a == null ? copy("人工核价", "Manual Quote") : fmtMoney(Number(a), String(sA.currency ?? "USD")), b: b == null ? copy("人工核价", "Manual Quote") : fmtMoney(Number(b), String(sB.currency ?? "USD")) });
    }
    const modKeys = new Set([...Object.keys(sA.module_rates ?? {}), ...Object.keys(sB.module_rates ?? {})]);
    for (const mk of modKeys) {
      const optsA = (sA.module_rates?.[mk]?.options ?? {}) as Row;
      const optsB = (sB.module_rates?.[mk]?.options ?? {}) as Row;
      for (const ok of new Set([...Object.keys(optsA), ...Object.keys(optsB)])) {
        const va = optsA[ok]?.unit_cents ?? null;
        const vb = optsB[ok]?.unit_cents ?? null;
        if (va !== vb) rows.push({ key: `${mk}:${ok}`, a: va == null ? "—" : fmtMoney(Number(va), String(sA.currency ?? "USD")), b: vb == null ? "—" : fmtMoney(Number(vb), String(sB.currency ?? "USD")) });
      }
    }
    for (const field of ["minimum_order_cents", "order_fixed_fee_cents", "rounding_mode", "auto_volume_discount_enabled", "max_online_quantity", "quote_validity_hours"]) {
      if (String(sA[field] ?? "") !== String(sB[field] ?? "")) {
        rows.push({ key: `rule:${field}`, a: String(sA[field] ?? "—"), b: String(sB[field] ?? "—") });
      }
    }
    return rows;
  })();

  return (
    <div className="desk-stack">
      <div className="actions" style={{ marginBottom: 4 }}>
        <button
          type="button"
          className={`button sm${deskTab === "pricing" ? " primary" : ""}`}
          onClick={() => setDeskTab("pricing")}
        >
          {copy("统一价格簿与审批（TASK-197）", "Unified Pricing Books & Approval (TASK-197)")}
        </button>
        <button
          type="button"
          className={`button sm${deskTab === "cost_margin" ? " primary" : ""}`}
          onClick={() => setDeskTab("cost_margin")}
        >
          {copy("工时统计、成本模型与毛利沙盘（TASK-198）", "Hours, Cost Model & Margin Sandbox (TASK-198)")}
        </button>
        <button
          type="button"
          className={`button sm${deskTab === "capacity_sla" ? " primary" : ""}`}
          onClick={() => setDeskTab("capacity_sla")}
        >
          {copy("产能与 SLA 计算底座（TASK-199）", "Capacity & SLA Engine (TASK-199)")}
        </button>
      </div>
      {deskTab === "capacity_sla" ? (
        <AdminCapacitySlaPanel actor={actor} />
      ) : deskTab === "cost_margin" ? (
        <AdminCostMarginPanel actor={actor} />
      ) : (
        <>
      <Panel
        title={copy("统一商业定价与审批配置中心（PAGE-M22）", "Unified Commercial Pricing & Approval Hub (PAGE-M22)")}
        subtitle={copy(
          "管理内部复杂度基价（对客严格隐藏）、M01–M11 模块分项定价与依赖/互斥、21 种合法计费单位、Compare/Golden 专项模型、优惠与覆盖规则、批量调价预览与 §43.2 算例核算。",
          "Manage internal complexity base rates (hidden from customers), M01–M11 module rates & dependencies/exclusions, 21 valid billing units, Compare/Golden fees, overrides & discounts, batch adjustment previews, and §43.2 worked examples.",
        )}
        badge={
          <div className="actions">
            {canEdit && (
              <>
                <button
                  type="button"
                  className="button sm"
                  onClick={() => setShowCreateForm((prev) => !prev)}
                >
                  {showCreateForm ? copy("收起新建表单", "Hide Create Form") : copy("+ 新建定价簿", "+ New Pricing Book")}
                </button>
                <Action
                  sm
                  primary
                  run={async () => {
                    const res = (await request("/staff/admin/pricing/seed-init", "POST", {})) as Row;
                    setBanner(
                      copy(
                        `§43.2 定价簿幂等初始化完成（${String(res.seed_version)}）：新增 ${String(res.inserted_counts?.pricing_books ?? 0)} 套，保留既有 ${String(res.skipped_existing_counts?.pricing_books ?? 0)} 套（默认沙盒草稿态，需 TASK-197B 商业签收后方可开放真实生产售卖）。`,
                        `§43.2 pricing books initialized (${String(res.seed_version)}): inserted ${String(res.inserted_counts?.pricing_books ?? 0)}, kept ${String(res.skipped_existing_counts?.pricing_books ?? 0)} (sandbox draft; live production sale requires TASK-197B commercial sign-off).`,
                      ),
                    );
                    reloadAll();
                  }}
                >
                  {copy("幂等初始化 §43.2 定价草稿簿", "Initialize §43.2 Draft Books")}
                </Action>
              </>
            )}
          </div>
        }
      >
        {overviewLoad.error && <ErrorBlock error={overviewLoad.error} />}
        {listLoad.error && <ErrorBlock error={listLoad.error} />}
        {detailLoad.error && <ErrorBlock error={detailLoad.error} />}
        {actionError && (
          <div className="notice" style={{ borderColor: "#dc2626", color: "#991b1b", marginBottom: 12 }}>
            {actionError}
          </div>
        )}
        {banner && (
          <div className="notice" style={{ marginBottom: 12 }}>
            {banner}
          </div>
        )}

        {showCreateForm && canEdit && (
          <div className="card-soft" style={{ marginBottom: 14 }}>
            <Form
              label={copy("新建统一商业定价草稿簿（基于现有基线结构创建）", "Create Unified Commercial Pricing Draft (from existing baseline)")}
              run={async (f) => {
                const baselineId = text(f, "baseline_id");
                if (!baselineId) {
                  throw new Error(copy("请先点击右上角「幂等初始化 §43.2 定价草稿簿」生成基线模板后再新建。", "Click 'Initialize §43.2 Draft Books' first to generate a baseline template."));
                }
                const baseRes = (await request(`/staff/admin/pricing/books/${baselineId}`)) as Row;
                const base = baseRes.book as Row;
                const created = (await request("/staff/admin/pricing/books", "POST", {
                  code: text(f, "code").toLowerCase(),
                  name_zh: text(f, "name_zh"),
                  name_en: text(f, "name_en"),
                  description_zh: text(f, "description_zh"),
                  description_en: text(f, "description_en"),
                  currency: text(f, "currency") || "USD",
                  rounding_mode: base.rounding_mode ?? "ceil",
                  auto_volume_discount_enabled: false,
                  volume_discount_justification: null,
                  minimum_order_cents: Number(base.minimum_order_cents ?? 0),
                  order_fixed_fee_cents: Number(base.order_fixed_fee_cents ?? 0),
                  max_online_quantity: Number(base.max_online_quantity ?? 300),
                  max_online_total_cents: Number(base.max_online_total_cents ?? 5_000_000),
                  quote_validity_hours: Number(base.quote_validity_hours ?? 72),
                  complexity_rates: base.complexity_rates,
                  module_rates: base.module_rates,
                  service_rules: base.service_rules,
                  product_type_overrides: {},
                  customer_overrides: {},
                  discount_rules: [],
                  volume_discount_tiers: [],
                  commercial_policy_matrix: {},
                  note: "Created via PAGE-M22 + New Pricing Book",
                })) as Row;
                setShowCreateForm(false);
                setSelectedId(String(created.id));
                resetDrafts();
                setBanner(copy(`已创建新定价草稿簿 ${String(created.code)}`, `Created pricing draft ${String(created.code)}`));
                reloadAll();
              }}
            >
              <div className="inline-form">
                <Select
                  name="baseline_id"
                  label={copy("参考结构基线", "Baseline Structure")}
                  choices={books.map((b) => ({ id: String(b.id), label: `${String(b.code)} · ${String(zh ? b.name_zh : (b.name_en ?? b.name_zh))}` }))}
                />
                <Field name="code" label={copy("唯一编码（小写字母/数字/下划线）", "Unique Code (lowercase/digits/underscore)")} value="apparel_custom_usd" />
                <Field name="name_zh" label={copy("中文名称", "Chinese Name")} value={copy("定制服装质检定价草稿", "Custom Apparel Pricing Draft")} />
                <Field name="name_en" label="English Name" value="Custom Apparel Pricing Schedule" />
                <Select
                  name="currency"
                  label={copy("结算币种", "Settlement Currency")}
                  choices={[
                    { id: "USD", label: "USD" },
                    { id: "CNY", label: "CNY" },
                    { id: "HKD", label: "HKD" },
                    { id: "EUR", label: "EUR" },
                    { id: "GBP", label: "GBP" },
                  ]}
                />
                <Field name="description_zh" label={copy("中文说明", "Chinese Description")} value={copy("新建模块化定价草稿簿", "New modular pricing draft (ZH)")} required={false} />
                <Field name="description_en" label="English Description" value="New modular pricing draft" required={false} />
              </div>
            </Form>
          </div>
        )}

        {overview?.summary && (
          <div className="metric-grid">
            <div className="metric-card">
              <span className="muted small">{copy("统一价格簿", "Unified Pricing Books")}</span>
              <strong>{copy(`${overview.summary.total_books ?? 0} 套（已发布 ${overview.summary.published_books ?? 0}）`, `${overview.summary.total_books ?? 0} books (${overview.summary.published_books ?? 0} published)`)}</strong>
              <span className="small muted">{copy("支持 21 种标准计费单位 · 自动批量折扣默认关闭", "Supports 21 billing units · Auto volume discount disabled by default")}</span>
            </div>
            <div className="metric-card">
              <span className="muted small">{copy("不可变冻结版本", "Immutable Frozen Versions")}</span>
              <strong>{copy(`${overview.summary.versions_total ?? 0} 个历史版本`, `${overview.summary.versions_total ?? 0} versions`)}</strong>
              <span className="small muted">{copy("business_approved=false（仅限验收/沙盒测试）", "business_approved=false (acceptance/sandbox only)")}</span>
            </div>
            <div className="metric-card">
              <span className="muted small">{copy("已存档服务端正式报价单", "Archived Server Quotes")}</span>
              <strong>{copy(`${overview.summary.quotes_total ?? 0} 笔有效/锁定报价`, `${overview.summary.quotes_total ?? 0} active/locked quotes`)}</strong>
              <span className="small muted">{copy("新价发布自动拦截过期/PRICE_CHANGED（T01/T30）", "New releases block stale/PRICE_CHANGED quotes (T01/T30)")}</span>
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title={copy("价格簿目录与独立审核状态", "Pricing Book Catalog & Independent Review")}
        subtitle={copy("遵循严格三权分立：财务/超管起草与提审，非作者独立审核人（reviewer/super_admin）批准发布不可变版本。", "Strict SoD: finance/super_admin drafts & submits; independent reviewer publishes immutable versions.")}
      >
        <div className="inline-form" style={{ marginBottom: 12 }}>
          <label>
            <span>{copy("状态筛选", "Status Filter")}</span>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">{copy("全部", "All")}</option>
              <option value="draft">{copy("草稿 (draft)", "Draft (draft)")}</option>
              <option value="in_review">{copy("待审核 (in_review)", "In Review (in_review)")}</option>
              <option value="published">{copy("已发布 (published)", "Published (published)")}</option>
              <option value="retired">{copy("已退役 (retired)", "Retired (retired)")}</option>
            </select>
          </label>
          <label>
            <span>{copy("编码/名称搜索", "Search Code / Name")}</span>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="apparel_modular_usd" />
          </label>
        </div>

        {cloningBook && canEdit && (
          <div className="card-soft" style={{ marginBottom: 14 }}>
            <Form
              key={String(cloningBook.id)}
              label={copy(`复制「${String(cloningBook.name_zh)}」为新定价簿`, `Clone "${String(cloningBook.name_en ?? cloningBook.name_zh)}" as New Book`)}
              run={async (f) => {
                const created = (await request(`/staff/admin/pricing/books/${cloningBook.id}/clone`, "POST", {
                  code: text(f, "code").toLowerCase(),
                  name_zh: text(f, "name_zh"),
                  name_en: text(f, "name_en"),
                })) as Row;
                setSelectedId(String(created.id));
                resetDrafts();
                setBanner(copy(`已复制定价簿 ${String(created.code)} 为新草稿`, `Cloned pricing book ${String(created.code)} as new draft`));
                reloadAll();
              }}
            >
              <div className="inline-form">
                <Field name="code" label={copy("新编码", "New Code")} value={`${String(cloningBook.code)}_v2`} />
                <Field name="name_zh" label={copy("中文名称", "Chinese Name")} value={`${String(cloningBook.name_zh)}${copy("（副本）", " (Clone)")}`} />
                <Field name="name_en" label="English Name" value={`${String(cloningBook.name_en)} (Clone)`} />
                <button type="button" className="button sm" onClick={() => setCloningBook(null)}>
                  {copy("取消复制", "Cancel Clone")}
                </button>
              </div>
            </Form>
          </div>
        )}

        <Table
          headers={[
            copy("编码", "Code"),
            copy("名称 / 范围", "Name / Scope"),
            copy("币种与自动折扣", "Currency & Auto Discount"),
            copy("状态 / 版本", "Status / Version"),
            copy("操作", "Actions"),
          ]}
          rows={books.map((b) => {
            const isAuthor = b.created_by === actor.id || b.submitted_by === actor.id;
            const cur = String(b.currency ?? "USD");
            return [
              <span key="c" className="code">{String(b.code)}</span>,
              <div key="n" className="cell-stack">
                <strong>{String(zh ? b.name_zh : (b.name_en ?? b.name_zh))}</strong>
                <small className="muted">{liveBookId === b.id ? copy("正式价表已启用", "Production schedule active") : copy(`候选范围：${String(b.publication_scope)}`, `Scope: ${String(b.publication_scope)}`)}</small>
              </div>,
              <div key="cur" className="cell-stack small">
                <span>{cur} · {copy("最低消费", "Min order")} {fmtMoney(Number(b.minimum_order_cents ?? 0), cur)}</span>
                <span className="muted">{copy("自动数量折扣：", "Auto volume discount: ")}{b.auto_volume_discount_enabled ? copy("开启（有工时依据）", "On (labor-justified)") : copy("关闭（默认）", "Off (default)")}</span>
              </div>,
              <div key="st" className="cell-stack">
                <Tag tone={STATUS_TONE[String(b.status)] ?? "gray"}>{String(b.status)}</Tag>
                <small className="muted">{copy("草稿", "Draft")} d{String(b.current_draft_version)} {b.published_version ? `· ${copy("已发布", "Published")} v${String(b.published_version)}` : ""}</small>
              </div>,
              <div key="op" className="row flexwrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="button sm primary"
                  onClick={() => {
                    setSelectedId(String(b.id));
                    resetDrafts();
                  }}
                >
                  {copy("可视化配置与算例", "Configure & Examples")}
                </button>
                {canEdit && (
                  <button type="button" className="button sm" onClick={() => setCloningBook(b)}>
                    {copy("复制", "Clone")}
                  </button>
                )}
                {canEdit && (
                  <Action
                    sm
                    run={async () => {
                      const snap = (await request(`/staff/admin/pricing/books/${b.id}/export`)) as Row;
                      setSelectedId(String(b.id));
                      setExportSnapshot(snap);
                    }}
                  >
                    {copy("导出快照", "Export Snapshot")}
                  </Action>
                )}
                {canEdit && b.status === "draft" && (
                  <Action
                    sm
                    run={async () => {
                      await request(`/staff/admin/pricing/books/${b.id}/submit`, "POST", {});
                      resetDrafts();
                      setBanner(copy(`价格簿 ${String(b.code)} 已提交独立审核`, `Pricing book ${String(b.code)} submitted for independent review`));
                      reloadAll();
                    }}
                  >
                    {copy("提审", "Submit")}
                  </Action>
                )}
                {canReview && (b.status === "draft" || b.status === "in_review") && !isAuthor && (
                  <Action
                    sm
                    primary
                    run={async () => {
                      await request(`/staff/admin/pricing/books/${b.id}/publish`, "POST", { publication_scope: "sandbox_acceptance", note: "Independent review publish (sandbox)" });
                      resetDrafts();
                      setBanner(copy(`已独立审核并冻结发布价格簿 ${String(b.code)}`, `Independently reviewed & published ${String(b.code)}`));
                      reloadAll();
                    }}
                  >
                    {copy("独立发布", "Publish (SoD)")}
                  </Action>
                )}
                {canReview && (b.status === "draft" || b.status === "in_review") && !isAuthor && (
                  <Action sm run={async () => {
                    await request(`/staff/admin/pricing/books/${b.id}/publish`, "POST", { publication_scope: "production_pending_197b" });
                    resetDrafts();
                    setBanner(copy("已冻结正式候选价表，待商业批准与 TASK-243 签收", "Production candidate frozen pending commercial approval & TASK-243 sign-off"));
                    reloadAll();
                  }}>{copy("冻结正式候选", "Freeze Production Candidate")}</Action>
                )}
                {actor.roles.includes("super_admin") && b.publication_scope === "production_pending_197b" && b.latest_published_version_id && (
                  <Action sm run={async () => {
                    await request(`/staff/admin/pricing/books/${b.id}/publish`, "POST", { publication_scope: "production" });
                    setBanner(copy("已启用签收对应的正式价表与 SLA", "Activated signed-off production pricing book & SLA"));
                    reloadAll();
                  }}>{copy("启用已签收的价表与 SLA", "Activate Signed-Off Schedule & SLA")}</Action>
                )}
                {canEdit && b.status === "published" && (
                  <Action
                    sm
                    run={async () => {
                      await request(`/staff/admin/pricing/books/${b.id}/retire`, "POST", {});
                      resetDrafts();
                      setBanner(copy(`已下线退役价格簿 ${String(b.code)}`, `Retired pricing book ${String(b.code)}`));
                      reloadAll();
                    }}
                  >
                    {copy("退役", "Retire")}
                  </Action>
                )}
              </div>,
            ];
          })}
          empty={copy("尚未初始化定价簿，请点击上方按钮初始化 §43.2 服装模块化定价草稿。", "No pricing books yet; click Initialize above to seed §43.2 apparel modular drafts.")}
        />

        {exportSnapshot && (
          <div className="card-soft" style={{ marginTop: 12 }}>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
              <strong>{copy("快照导出：", "Snapshot Export: ")}{String(exportSnapshot.book?.code ?? "")}（{String(exportSnapshot.exported_at ?? "")}）</strong>
              <button type="button" className="button sm" onClick={() => setExportSnapshot(null)}>
                {copy("关闭导出预览", "Close Export Preview")}
              </button>
            </div>
            <pre className="small" style={{ maxHeight: 240, overflow: "auto", margin: 0 }}>
              {JSON.stringify(exportSnapshot, null, 2)}
            </pre>
          </div>
        )}
      </Panel>

      {selectedId && book && (
        <>
          <Panel
            title={`${copy("可视化定价矩阵编辑器：", "Visual Pricing Matrix Editor: ")}${String(zh ? (draftMeta?.name_zh ?? book.name_zh) : (draftMeta?.name_en ?? book.name_en ?? book.name_zh))} (${String(book.code)})`}
            subtitle={copy("禁止散落硬编码，全部费率使用整数最小货币单位，支持所见即所得调整后一键运行 §43.2 四组算例检验。", "All rates stored in integer minor units; supports live adjustments and one-click §43.2 worked-example verification.")}
            badge={
              canEdit && hasUnsaved ? (
                <div className="actions">
                  <Action sm primary run={saveBookDraft}>
                    {copy("保存全部价格改动为新草稿", "Save All Changes as Draft")}
                  </Action>
                  <button type="button" className="button sm" onClick={() => resetDrafts(false)}>
                    {copy("放弃未保存改动", "Discard Unsaved Changes")}
                  </button>
                </div>
              ) : null
            }
          >
            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>{copy("0. 价格簿基础信息、币种与排期设置", "0. Pricing Book Metadata, Currency & Schedule")}</strong>
              <div className="inline-form" style={{ marginTop: 8 }}>
                <label>
                  <span>{copy("中文名称", "Chinese Name")}</span>
                  <input
                    disabled={!canEdit}
                    value={String(draftMeta?.name_zh ?? book.name_zh ?? "")}
                    onChange={(e) => setDraftMeta({ ...(draftMeta ?? {}), name_zh: e.target.value })}
                  />
                </label>
                <label>
                  <span>English Name</span>
                  <input
                    disabled={!canEdit}
                    value={String(draftMeta?.name_en ?? book.name_en ?? "")}
                    onChange={(e) => setDraftMeta({ ...(draftMeta ?? {}), name_en: e.target.value })}
                  />
                </label>
                <label>
                  <span>{copy("结算币种", "Currency")}</span>
                  <select
                    disabled={!canEdit}
                    value={activeCurrency}
                    onChange={(e) => setDraftMeta({ ...(draftMeta ?? {}), currency: e.target.value })}
                  >
                    {["USD", "CNY", "HKD", "EUR", "GBP"].map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{copy("取整模式", "Rounding Mode")}</span>
                  <select
                    disabled={!canEdit}
                    value={String(draftOrderRules?.rounding_mode ?? book.rounding_mode ?? "ceil")}
                    onChange={(e) => setDraftOrderRules({ ...(draftOrderRules ?? {}), rounding_mode: e.target.value })}
                  >
                    <option value="ceil">{copy("向上取整 (ceil)", "Ceiling (ceil)")}</option>
                    <option value="round">{copy("四舍五入 (round)", "Round half up (round)")}</option>
                    <option value="floor">{copy("向下取整 (floor)", "Floor (floor)")}</option>
                  </select>
                </label>
                <label>
                  <span>{copy("中文说明", "Chinese Description")}</span>
                  <input
                    disabled={!canEdit}
                    value={String(draftMeta?.description_zh ?? book.description_zh ?? "")}
                    onChange={(e) => setDraftMeta({ ...(draftMeta ?? {}), description_zh: e.target.value })}
                  />
                </label>
                <label>
                  <span>English Description</span>
                  <input
                    disabled={!canEdit}
                    value={String(draftMeta?.description_en ?? book.description_en ?? "")}
                    onChange={(e) => setDraftMeta({ ...(draftMeta ?? {}), description_en: e.target.value })}
                  />
                </label>
                <label>
                  <span>{copy("定时生效时间（effective_from，留空则发布即刻生效）", "Scheduled Effective Time (effective_from, blank = immediate)")}</span>
                  <input
                    type="datetime-local"
                    disabled={!canEdit}
                    value={toDatetimeLocalValue(activeEffectiveFrom)}
                    onChange={(e) =>
                      setDraftOrderRules({
                        ...(draftOrderRules ?? {}),
                        effective_from: e.target.value ? new Date(e.target.value).toISOString() : null,
                      })
                    }
                  />
                </label>
              </div>
            </div>

            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>{copy("1. 内部复杂度基价（L1–L5 · 对客户端及公开目录严格隐藏）", "1. Internal Complexity Base Rates (L1–L5 · strictly hidden from customers)")}</strong>
              <Table
                headers={[copy("等级编码（内部）", "Tier Code (Internal)"), copy("说明", "Label"), copy("单件基价（最小货币单位）", "Unit Rate (minor units)"), copy("折算金额", "Formatted"), copy("计价模式", "Billing Unit")]}
                rows={["L1", "L2", "L3", "L4", "L5"].map((lvl) => {
                  const def = activeComplexity[lvl] ?? {};
                  return [
                    <span key="l" className="code">{lvl}</span>,
                    <span key="n" className="small">{String(zh ? (def.name_zh ?? lvl) : (def.name_en ?? def.name_zh ?? lvl))}</span>,
                    lvl === "L5" ? (
                      <span key="c" className="muted small">{copy("人工专员核价", "Manual specialist quote")}</span>
                    ) : (
                      <input
                        key="c"
                        type="number"
                        disabled={!canEdit}
                        value={Number(def.unit_cents ?? 0)}
                        onChange={(e) => {
                          const next = structuredClone(activeComplexity);
                          next[lvl] = { ...def, unit_cents: Number(e.target.value) };
                          setDraftComplexity(next);
                        }}
                      />
                    ),
                    <strong key="u">{def.unit_cents != null ? fmtMoney(Number(def.unit_cents), activeCurrency) : "Manual Quote"}</strong>,
                    <span key="m" className="small code">{String(def.billing_unit ?? "per_piece")}</span>,
                  ];
                })}
              />
            </div>

            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>{copy("2. 服务模块费用、依赖与互斥配置（M01–M11）", "2. Service Module Rates, Prerequisites & Exclusions (M01–M11)")}</strong>
              <Table
                headers={[copy("模块", "Module"), copy("模块名称与选项", "Module Name & Option"), copy("计费单位", "Billing Unit"), copy("前置依赖 (requires)", "Requires"), copy("互斥模块 (mutually_exclusive_with)", "Mutually Exclusive With"), copy("单价（cents）", "Rate (cents)"), copy("金额", "Formatted")]}
                rows={Object.entries(activeModules).flatMap(([mCode, mod]) => {
                  const modObj = mod as Row;
                  return Object.entries(modObj.options ?? {}).map(([optKey, opt]: [string, any]) => [
                    <span key="m" className="code">{mCode}:{optKey}</span>,
                    <div key="n" className="cell-stack small">
                      <strong>{String(zh ? modObj.name_zh : (modObj.name_en ?? modObj.name_zh))}</strong>
                      <span className="muted">{String(zh ? opt.label_zh : (opt.label_en ?? opt.label_zh))}</span>
                    </div>,
                    <span key="u" className="code small">{String(opt.billing_unit ?? modObj.billing_unit)}</span>,
                    <input
                      key="req"
                      disabled={!canEdit || mCode === "M01"}
                      value={(modObj.requires ?? []).join(",")}
                      placeholder="M01"
                      onChange={(e) => {
                        const next = structuredClone(activeModules);
                        next[mCode].requires = e.target.value
                          .split(",")
                          .map((s) => s.trim().toUpperCase())
                          .filter(Boolean);
                        setDraftModules(next);
                      }}
                    />,
                    <input
                      key="ex"
                      disabled={!canEdit || mCode === "M01"}
                      value={(modObj.mutually_exclusive_with ?? []).join(",")}
                      placeholder={copy("无", "None")}
                      onChange={(e) => {
                        const next = structuredClone(activeModules);
                        next[mCode].mutually_exclusive_with = e.target.value
                          .split(",")
                          .map((s) => s.trim().toUpperCase())
                          .filter(Boolean);
                        setDraftModules(next);
                      }}
                    />,
                    <input
                      key="c"
                      type="number"
                      disabled={!canEdit || opt.manual_quote}
                      value={Number(opt.unit_cents ?? 0)}
                      onChange={(e) => {
                        const next = structuredClone(activeModules);
                        next[mCode].options[optKey].unit_cents = Number(e.target.value);
                        setDraftModules(next);
                      }}
                    />,
                    <strong key="usd">{opt.manual_quote ? copy("人工报价", "Manual Quote") : fmtMoney(Number(opt.unit_cents ?? 0), activeCurrency)}</strong>,
                  ]);
                })}
              />
            </div>

            {activeModules.M10 && <div className="card-soft stack-sm">
              <strong>{zh ? "M10 视频交付限制" : "M10 video delivery limits"}</strong>
              {Object.entries(activeModules.M10.options ?? {}).map(([optionCode, value]) => {
                const option = value as Row;
                const spec = option.video_spec;
                const update = (nextSpec: Row | undefined) => {
                  const next = structuredClone(activeModules);
                  if (nextSpec) next.M10.options[optionCode].video_spec = nextSpec;
                  else delete next.M10.options[optionCode].video_spec;
                  setDraftModules(next);
                };
                const limits = [
                  ["max_duration_sec", zh ? "时长上限（秒）" : "Duration limit (seconds)", 5, 600],
                  ["min_width", zh ? "最小像素宽度" : "Minimum width (px)", 1, 3840],
                  ["min_height", zh ? "最小像素高度" : "Minimum height (px)", 1, 2160],
                  ["max_size_bytes", zh ? "文件字节上限" : "File size limit (bytes)", 1, 120_000_000],
                  ["max_clips", zh ? "每组最多段数" : "Maximum clips per group", 1, 20],
                ] as const;
                return <fieldset key={optionCode} className="fields" disabled={!canEdit}>
                  <legend>{zh ? option.label_zh : option.label_en}</legend>
                  <label><input type="checkbox" checked={Boolean(spec)} onChange={event => update(event.target.checked ? {
                    max_duration_sec:Number(/^up_to_(\d+)s$/.exec(optionCode)?.[1] ?? 30),
                    min_width:1280,min_height:720,max_size_bytes:80_000_000,max_clips:5,mime:"video/mp4",
                  } : undefined)} />{zh ? "配置 MP4 原件的交付限制" : "Configure delivery limits for original MP4 files"}</label>
                  {spec && limits.map(([key,label,min,max]) => <label key={key}>{label}
                    <input type="number" step={1} min={min} max={max} value={spec[key]} onChange={event =>
                      update({...spec,[key]:Number(event.target.value)})} />
                  </label>)}
                </fieldset>;
              })}
            </div>}
            <div className="card-soft" style={{ marginBottom: 14 }}>
              <fieldset className="form" disabled={!canEdit}>
                <legend>{zh ? "客户下单的标准质检预设" : "Standard inspection preset for checkout"}</legend>
                <div className="fields">
                  <label>{zh ? "商品品类" : "Product category"}
                    <select value={currentPresetCategory} onChange={e => setPresetCategory(e.target.value)}>
                      {categories.map(category => <option key={category.slug} value={category.slug}>
                        {category.labels[locale] ?? category.labels[zh ? "zh" : "en"] ?? category.slug}
                      </option>)}
                    </select>
                  </label>
                  <label>{zh ? "直接显示抽检设置的起始件数" : "Show sampling settings at this quantity"}
                    <input type="number" min={1} max={5000} value={activeServiceRules.checkout_sampling_threshold ?? 20}
                      onChange={e => setDraftServiceRules({ ...activeServiceRules, checkout_sampling_threshold: Number(e.target.value) })} />
                  </label>
                  {currentPresetCategory && Object.entries(activeModules).filter(([code]) => code !== "M01").map(([code, module]) => {
                    const options = Object.entries(module.options ?? {}).filter(([, option]: [string, any]) =>
                      !option.manual_quote && !option.requires_destructive_auth);
                    if (!options.length) return null;
                    return <label key={code}>{zh ? module.name_zh : module.name_en}
                      <select value={standardPreset.find((entry: { module_code: string }) => entry.module_code === code)?.option_code ?? ""}
                        onChange={e => {
                          const entries = standardPreset.filter((entry: { module_code: string }) => entry.module_code !== code);
                          if (e.target.value) entries.push({ module_code: code, option_code: e.target.value });
                          setDraftServiceRules({
                            ...activeServiceRules,
                            standard_preset_by_category: { ...categoryPresets, [currentPresetCategory]: entries },
                          });
                        }}>
                        <option value="">{zh ? "不包含此项目" : "Exclude this module"}</option>
                        {options.map(([value, option]: [string, any]) =>
                          <option key={value} value={value}>{zh ? option.label_zh : option.label_en}</option>)}
                      </select>
                    </label>;
                  })}
                </div>
              </fieldset>
            </div>
            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>{copy("3. 样品比较、确认样匹配、自动数量折扣政策与订单/风险阈值（§07–§08 / §43.2）", "3. Comparison, Golden Match, Auto Volume Discount & Order/Risk Caps (§07–§08 / §43.2)")}</strong>
              <div className="inline-form" style={{ marginTop: 8 }}>
                <label>
                  <span>{copy("两件比较费 (cents)", "2-Item Compare Fee (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(activeServiceRules.compare_2_items_cents ?? 0)}
                    onChange={(e) => setDraftServiceRules({ ...activeServiceRules, compare_2_items_cents: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>{copy("三件比较费 (cents)", "3-Item Compare Fee (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(activeServiceRules.compare_3_items_cents ?? 0)}
                    onChange={(e) => setDraftServiceRules({ ...activeServiceRules, compare_3_items_cents: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>{copy("超3件每增加1件 (cents)", "Extra Item Over 3 (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(activeServiceRules.compare_extra_item_cents ?? 0)}
                    onChange={(e) => setDraftServiceRules({ ...activeServiceRules, compare_extra_item_cents: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>{copy("确认样建档封存 (cents)", "Golden Seal Fee (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(activeServiceRules.golden_archive_seal_cents ?? 0)}
                    onChange={(e) => setDraftServiceRules({ ...activeServiceRules, golden_archive_seal_cents: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>{copy("单批次调用确认样 (cents)", "Golden Callout Batch Fee (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(activeServiceRules.golden_call_batch_cents ?? 0)}
                    onChange={(e) => setDraftServiceRules({ ...activeServiceRules, golden_call_batch_cents: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>{copy("单件确认样匹配费 (cents)", "Golden Match Per Item (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(activeServiceRules.golden_match_item_cents ?? 0)}
                    onChange={(e) => setDraftServiceRules({ ...activeServiceRules, golden_match_item_cents: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>{copy("订单固定受理费 (cents)", "Fixed Order Fee (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(draftOrderRules?.order_fixed_fee_cents ?? book.order_fixed_fee_cents ?? 0)}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), order_fixed_fee_cents: Number(e.target.value) })
                    }
                  />
                </label>
                <label>
                  <span>{copy("最低订单金额 (cents, 0=不设)", "Min Order Total (cents, 0=none)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(draftOrderRules?.minimum_order_cents ?? book.minimum_order_cents ?? 0)}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), minimum_order_cents: Number(e.target.value) })
                    }
                  />
                </label>
                <label>
                  <span>{copy("在线自动报价数量上限", "Max Online Auto-Quote Qty")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(draftOrderRules?.max_online_quantity ?? book.max_online_quantity ?? 300)}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), max_online_quantity: Number(e.target.value) })
                    }
                  />
                </label>
                <label>
                  <span>{copy("在线自动报价总额上限 (cents)", "Max Online Total (cents)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(draftOrderRules?.max_online_total_cents ?? book.max_online_total_cents ?? 5_000_000)}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), max_online_total_cents: Number(e.target.value) })
                    }
                  />
                </label>
                <label>
                  <span>{copy("报价有效期（小时）", "Quote Validity (hours)")}</span>
                  <input
                    type="number"
                    disabled={!canEdit}
                    value={Number(draftOrderRules?.quote_validity_hours ?? book.quote_validity_hours ?? 72)}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), quote_validity_hours: Number(e.target.value) })
                    }
                  />
                </label>
                <label>
                  <span>{copy("启用自动数量折扣（须填工时效率依据）", "Enable Auto Volume Discount (requires labor justification)")}</span>
                  <input
                    type="checkbox"
                    disabled={!canEdit}
                    checked={Boolean(draftOrderRules?.auto_volume_discount_enabled ?? book.auto_volume_discount_enabled)}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), auto_volume_discount_enabled: e.target.checked })
                    }
                  />
                </label>
                <label>
                  <span>{copy("工时效率依据说明（开启批量折扣必填）", "Labor Efficiency Justification (required if enabled)")}</span>
                  <input
                    disabled={!canEdit}
                    value={String(
                      draftOrderRules && "volume_discount_justification" in draftOrderRules
                        ? (draftOrderRules.volume_discount_justification ?? "")
                        : (book.volume_discount_justification ?? ""),
                    )}
                    placeholder={copy("如：同款连续测量可复用量尺基准节约20%工时", "e.g. Same-SKU setup reuses gauge baseline, saving 20% labor")}
                    onChange={(e) =>
                      setDraftOrderRules({ ...(draftOrderRules ?? {}), volume_discount_justification: e.target.value || null })
                    }
                  />
                </label>
              </div>
            </div>

            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>{copy("4. 品类特化覆盖价、优惠券/促销规则与批量效率阶梯", "4. Product Overrides, Promo Discounts & Volume Efficiency Tiers")}</strong>
              {conditionalProduct && canEdit && <div className="stack-sm">
                <label className="field">
                  {zh ? "条件报价商品" : "Product for conditional pricing"}
                  <select value={conditionalProduct.code} onChange={event => setConditionalProductCode(event.target.value)}>
                    {conditionalProducts.map(product => <option key={product.code} value={product.code}>
                      {zh ? product.name_zh : product.name_en}
                    </option>)}
                  </select>
                </label>
                <Form key={conditionalProduct.code} label={zh ? "应用到价表草稿" : "Apply to pricing draft"} run={async data => {
                  const allowed = Object.fromEntries(conditionalProduct.questions.flatMap(question => {
                    const answer = text(data, question.key);
                    return answer ? [[question.key, answer === "true"]] : [];
                  }));
                  if (!Object.keys(allowed).length) throw new Error(zh ? "请至少设置一道核价条件。" : "Choose at least one construction condition.");
                  const cents = text(data, "conditional_unit_cents");
                  if (!cents) throw new Error(zh ? "请填写获批准的单价。" : "Enter the approved unit rate.");
                  setDraftPtOverrides({
                    ...activePtOverrides,
                    [conditionalProduct.code]: {
                      ...activePtOverrides[conditionalProduct.code], unit_cents: Number(cents),
                      manual_quote: false, conditional_answers: allowed,
                    },
                  });
                }}>
                  <div className="fields">
                    <label>{zh ? "符合条件时的单价（最小货币单位）" : "Eligible unit rate (minor currency units)"}
                      <input name="conditional_unit_cents" type="number" min={0} max={500000} step={1}
                        defaultValue={activePtOverrides[conditionalProduct.code]?.unit_cents ?? ""} required />
                    </label>
                    {conditionalProduct.questions.map(question => <label key={question.key}>
                      {zh ? question.label_zh : question.label_en}
                      <select name={question.key}
                        defaultValue={String(activePtOverrides[conditionalProduct.code]?.conditional_answers?.[question.key] ?? "")}>
                        <option value="">{zh ? "不作为核价条件" : "Not used for pricing"}</option>
                        <option value="true">{zh ? "有，允许在线报价" : "Yes qualifies for online pricing"}</option>
                        <option value="false">{zh ? "没有，允许在线报价" : "No qualifies for online pricing"}</option>
                      </select>
                    </label>)}
                  </div>
                </Form>
              </div>}
              <div style={{ marginTop: 8 }}>
                <Table
                  headers={[copy("品类编码 (product_type)", "Product Type Code"), copy("覆盖单价 (cents)", "Override Rate (cents)"), copy("转人工核价", "Quote Mode"), copy("备注", "Notes"), copy("操作", "Action")]}
                  rows={Object.entries(activePtOverrides).map(([ptCode, cfg]: [string, any]) => [
                    <span key="c" className="code">{ptCode}</span>,
                    <input
                      key="u"
                      type="number"
                      disabled={!canEdit}
                      value={Number(cfg.unit_cents ?? 0)}
                      onChange={(e) => {
                        const next = structuredClone(activePtOverrides);
                        next[ptCode] = { ...cfg, unit_cents: Number(e.target.value) };
                        setDraftPtOverrides(next);
                      }}
                    />,
                    <Tag key="m" tone={cfg.manual_quote ? "yellow" : "green"}>{cfg.manual_quote
                      ? (zh ? "人工报价" : "Staff quote") : cfg.conditional_answers
                      ? (zh ? "条件报价" : "Conditional") : (zh ? "在线报价" : "Online")}</Tag>,
                    <span key="n" className="small muted">{String(cfg.note ?? "—")}</span>,
                    canEdit ? (
                      <button
                        key="rm"
                        type="button"
                        className="button sm"
                        onClick={() => {
                          const next = structuredClone(activePtOverrides);
                          delete next[ptCode];
                          setDraftPtOverrides(next);
                        }}
                      >
                        {copy("移除", "Remove")}
                      </button>
                    ) : null,
                  ])}
                  empty={copy("暂无品类覆盖特价（默认遵循 L1–L4 复杂度基价）", "No product overrides (uses L1–L4 complexity base rates)")}
                />
                {canEdit && (
                  <Form
                    label={copy("新增品类特价覆盖", "Add Product Type Override")}
                    run={async (f) => {
                      const code = text(f, "pt_code").toLowerCase();
                      if (!code) return;
                      const next = structuredClone(activePtOverrides);
                      next[code] = {
                        ...next[code],
                        unit_cents: Number(text(f, "unit_cents") || 0),
                        manual_quote: text(f, "manual_quote") === "yes",
                        note: text(f, "note") || undefined,
                      };
                      setDraftPtOverrides(next);
                    }}
                  >
                    <div className="inline-form">
                      <Field name="pt_code" label={copy("品类编码", "Product Type")} value="denim_jacket" />
                      <Field name="unit_cents" label={copy("单价 (cents)", "Unit Rate (cents)")} value="1500" />
                      <Select name="manual_quote" label={copy("人工核价", "Manual Quote")} choices={[{ id: "no", label: copy("否", "No") }, { id: "yes", label: copy("是", "Yes") }]} />
                      <Field name="note" label={copy("说明", "Notes")} value="" required={false} />
                    </div>
                  </Form>
                )}
              </div>

              <div style={{ marginTop: 12 }}>
                <Table
                  headers={[copy("优惠码", "Promo Code"), copy("名称", "Label"), copy("类型 / 幅度", "Type / Value"), copy("可叠加 / 门槛", "Stackable / Threshold"), copy("状态", "Status"), copy("操作", "Actions")]}
                  rows={activeDiscountRules.map((r, idx) => [
                    <span key="c" className="code">{String(r.code)}</span>,
                    <span key="n" className="small">{String(r.label_zh)} / {String(r.label_en)}</span>,
                    <span key="v" className="small">{r.kind === "percent_off" ? `${String(r.value)}% OFF` : fmtMoney(Number(r.value), activeCurrency)}</span>,
                    <span key="s" className="small muted">{r.stackable ? copy("可叠加", "Stackable") : copy("互斥不可叠加", "Exclusive")} · {copy("门槛", "Min")} {fmtMoney(Number(r.min_subtotal_cents ?? 0), activeCurrency)}</span>,
                    <Tag key="a" tone={r.active ? "green" : "gray"}>{r.active ? copy("启用", "Active") : copy("停用", "Inactive")}</Tag>,
                    canEdit ? (
                      <div key="op" className="row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="button sm"
                          onClick={() => {
                            const next = structuredClone(activeDiscountRules);
                            next[idx].active = !next[idx].active;
                            setDraftDiscountRules(next);
                          }}
                        >
                          {r.active ? copy("停用", "Disable") : copy("启用", "Enable")}
                        </button>
                        <button
                          type="button"
                          className="button sm"
                          onClick={() => setDraftDiscountRules(activeDiscountRules.filter((_, i) => i !== idx))}
                        >
                          {copy("删除", "Delete")}
                        </button>
                      </div>
                    ) : null,
                  ])}
                  empty={copy("暂无优惠券/促销规则", "No promo/discount rules")}
                />
                {canEdit && (
                  <Form
                    label={copy("新增优惠券/折扣规则", "Add Promo / Discount Rule")}
                    run={async (f) => {
                      const code = text(f, "code").toUpperCase();
                      if (!code) return;
                      const next = structuredClone(activeDiscountRules.filter((x) => x.code !== code));
                      next.push({
                        code,
                        label_zh: text(f, "label_zh"),
                        label_en: text(f, "label_en"),
                        kind: text(f, "kind") === "percent_off" ? "percent_off" : "fixed_cents",
                        value: Number(text(f, "value") || 1),
                        stackable: text(f, "stackable") === "yes",
                        min_subtotal_cents: Number(text(f, "min_subtotal_cents") || 0),
                        active: true,
                      });
                      setDraftDiscountRules(next);
                    }}
                  >
                    <div className="inline-form">
                      <Field name="code" label={copy("优惠码", "Code")} value="WELCOME10" />
                      <Field name="label_zh" label={copy("中文说明", "Chinese Label")} value={copy("新客立减", "New Client Credit")} />
                      <Field name="label_en" label="English Label" value="New Client Credit" />
                      <Select name="kind" label={copy("折扣类型", "Kind")} choices={[{ id: "fixed_cents", label: copy("固定减免 (cents)", "Fixed (cents)") }, { id: "percent_off", label: copy("百分比 (% , 1-100)", "Percent (%, 1-100)") }]} />
                      <Field name="value" label={copy("优惠幅度", "Amount / %")} value="500" />
                      <Select name="stackable" label={copy("可叠加", "Stackable")} choices={[{ id: "no", label: copy("不可叠加", "Exclusive") }, { id: "yes", label: copy("允许叠加", "Stackable") }]} />
                      <Field name="min_subtotal_cents" label={copy("最低小计门槛 (cents)", "Min Subtotal (cents)")} value="2000" />
                    </div>
                  </Form>
                )}
              </div>

              <div style={{ marginTop: 12 }}>
                <Table
                  headers={[copy("最小件数门槛 (min_qty)", "Min Qty Threshold (min_qty)"), copy("折扣比例 (%)", "Discount (%)"), copy("操作", "Actions")]}
                  rows={activeVolumeTiers.map((t, idx) => [
                    <span key="q" className="code">{copy(`${String(t.min_qty)} 件+`, `${String(t.min_qty)}+ pcs`)}</span>,
                    <strong key="p">{String(t.percent_off)}% OFF</strong>,
                    canEdit ? (
                      <button
                        key="rm"
                        type="button"
                        className="button sm"
                        onClick={() => setDraftVolumeTiers(activeVolumeTiers.filter((_, i) => i !== idx))}
                      >
                        {copy("删除", "Delete")}
                      </button>
                    ) : null,
                  ])}
                  empty={copy("暂无批量效率阶梯（默认关闭自动数量折扣）", "No volume efficiency tiers (auto volume discount disabled)")}
                />
                {canEdit && (
                  <Form
                    label={copy("新增批量效率折扣阶梯（仅在开启自动折扣并填写工时依据后生效）", "Add Volume Efficiency Tier (active only when auto discount + labor proof enabled)")}
                    run={async (f) => {
                      const minQty = Number(text(f, "min_qty") || 50);
                      const pct = Number(text(f, "percent_off") || 5);
                      const next = structuredClone(activeVolumeTiers.filter((t) => Number(t.min_qty) !== minQty));
                      next.push({ min_qty: minQty, percent_off: pct });
                      next.sort((a, b) => Number(a.min_qty) - Number(b.min_qty));
                      setDraftVolumeTiers(next);
                    }}
                  >
                    <div className="inline-form">
                      <Field name="min_qty" label={copy("件数门槛 (min_qty >= 2)", "Qty Threshold (min_qty >= 2)")} value="50" />
                      <Field name="percent_off" label={copy("折扣比例 (1-50%)", "Discount (1-50%)")} value="5" />
                    </div>
                  </Form>
                )}
              </div>
            </div>

            {canEdit && (
              <div className="card-soft" style={{ marginBottom: 14 }}>
                <Form
                  label={copy("5. 批量调价预演（必先生成差异预览，再确认写入草稿）", "5. Batch Rate Adjustment Preview (preview diffs before writing to draft)")}
                  run={async (f) => {
                    const payload = {
                      scope: text(f, "scope") || "module_rates",
                      operation: text(f, "operation") || "percent",
                      delta_value: Number(text(f, "delta_value") || 0),
                      dry_run: true,
                    };
                    const res = (await request(`/staff/admin/pricing/books/${book.id}/batch-adjust`, "POST", payload)) as Row;
                    setBatchDiffs(res.diffs ?? []);
                    setBatchPayload({ ...payload, dry_run: false });
                  }}
                >
                  <div className="inline-form">
                    <Select
                      name="scope"
                      label={copy("调整范围", "Adjustment Scope")}
                      choices={[
                        { id: "module_rates", label: copy("M01–M11 模块费率", "M01–M11 Module Rates") },
                        { id: "complexity_rates", label: copy("L1–L4 复杂度基价", "L1–L4 Complexity Base Rates") },
                        { id: "service_rules", label: copy("Compare / Golden 专项费率", "Compare / Golden Fees") },
                        { id: "product_type_overrides", label: copy("品类特价覆盖项", "Product Type Overrides") },
                        { id: "all", label: copy("全部标准费率", "All Standard Rates") },
                      ]}
                    />
                    <Select
                      name="operation"
                      label={copy("调价方式", "Operation")}
                      choices={[
                        { id: "percent", label: copy("按百分比 (%)", "Percentage (%)") },
                        { id: "fixed_cents", label: copy("固定增减最小货币单位 (cents)", "Fixed Delta (cents)") },
                      ]}
                    />
                    <Field name="delta_value" label={copy("调整幅度（支持负数）", "Delta Value (negatives allowed)")} value="10" />
                  </div>
                </Form>
                {batchDiffs && (
                  <div style={{ marginTop: 10 }}>
                    <Table
                      headers={[copy("目标项", "Target"), copy("调整前", "Before"), copy("调整后", "After")]}
                      rows={batchDiffs.map((d) => [
                        <span key="t" className="code">{String(d.target)}</span>,
                        <span key="b">{fmtMoney(Number(d.before_cents), activeCurrency)}</span>,
                        <strong key="a">{fmtMoney(Number(d.after_cents), activeCurrency)}</strong>,
                      ])}
                      empty={copy("无费率发生变化", "No rate changes")}
                    />
                    {batchPayload && batchDiffs.length > 0 && (
                      <div className="actions" style={{ marginTop: 8 }}>
                        <Action
                          sm
                          primary
                          run={async () => {
                            await request(`/staff/admin/pricing/books/${book.id}/batch-adjust`, "POST", batchPayload);
                            resetDrafts(false);
                            setBanner(copy("批量调价已写入草稿，请重新核算算例并提交独立审核", "Batch adjustment written to draft; re-verify examples & submit for SoD review"));
                            reloadAll();
                          }}
                        >
                          {copy(`确认应用以上 ${batchDiffs.length} 项调价到草稿`, `Apply ${batchDiffs.length} Rate Change(s) to Draft`)}
                        </Action>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </Panel>

          <Panel
            title={copy("§43.2 四组强制算例自动核算与沙盒报价模拟器", "§43.2 Mandatory Worked Examples & Sandbox Simulator")}
            subtitle={copy("验证四组逐项金额、计费单位与编译任务数；测试草稿即使发布也不代表真实营业批准（TASK-197B）。", "Verifies all four worked examples, units & compiled tasks; sandbox publish never grants live commercial approval (TASK-197B).")}
          >
            <Table
              headers={[copy("算例场景", "Scenario"), copy("标准预期", "Expected"), copy("引擎实算总额", "Calculated"), copy("明细分项", "Line Items"), copy("编译任务覆盖", "Compiled Tasks"), copy("结论", "Verdict")]}
              rows={workedExamples.map((ex) => {
                const res = ex.result as Row;
                return [
                  <strong key="k" className="small">{WORKED_TITLES[String(ex.key)] ? copy(...WORKED_TITLES[String(ex.key)]) : String(ex.key)}</strong>,
                  <span key="e" className="code">{fmtMoney(Number(ex.expected_cents), activeCurrency)}</span>,
                  <strong key="a" className="code">{fmtMoney(Number(res.total_cents), activeCurrency)}</strong>,
                  <span key="l" className="small">
                    {(res.line_items ?? []).map((li: Row) => `${String(li.code)}:${fmtMoney(Number(li.amount_cents), activeCurrency)}`).join(" + ")}
                  </span>,
                  <span key="t" className="small">
                    {copy("基础", "Base")} {String(res.compiled_task_plan?.base_task_count)} · {(res.compiled_task_plan?.module_coverages ?? []).map((mc: Row) => `${String(mc.module_code)}×${String(mc.task_count)}`).join(", ")}
                  </span>,
                  <Tag key="m" tone={ex.matched ? "green" : "red"}>{ex.matched ? "PASS" : "MISMATCH"}</Tag>,
                ];
              })}
              empty={copy("暂无算例", "No worked examples")}
            />

            <div className="card-soft" style={{ marginTop: 14 }}>
              <Form
                label={copy("自定义沙盒报价模拟（支持按比例覆盖取整验证）", "Custom Sandbox Quote Simulator (verifies percentage coverage rounding)")}
                run={async (f) => {
                  const qty = Number(text(f, "base_qty") || 10);
                  const pct = Number(text(f, "m02_pct") || 0);
                  const modules = pct > 0
                    ? [{ module_code: "M02", option_code: "points_5", coverage_mode: "percentage", coverage_pct: pct }]
                    : [];
                  const res = (await request(`/staff/admin/pricing/books/${book.id}/simulate`, "POST", {
                    service_type: text(f, "service_type") || "inspection",
                    product_type_code: text(f, "product_type_code") || "t_shirt",
                    base_qty: qty,
                    modules,
                    golden_sample_ids: text(f, "service_type") === "reference_match" ? ["SIM-GS-1"] : [],
                    allow_unpublished_catalog_in_sim: true,
                  })) as Row;
                  setSimResult(res);
                }}
              >
                <div className="inline-form">
                  <Select
                    name="service_type"
                    label={copy("服务类型", "Service Type")}
                    choices={[
                      { id: "inspection", label: "Product Inspection" },
                      { id: "compare", label: "Sample Comparison" },
                      { id: "reference_match", label: "Golden Sample Matching" },
                    ]}
                  />
                  <Field name="product_type_code" label={copy("服装品类编码", "Product Type Code")} value="t_shirt" />
                  <Field name="base_qty" label={copy("委托数量", "Quantity")} value="7" />
                  <Field name="m02_pct" label={copy("M02 抽检比例 (% , 0=不选)", "M02 Coverage % (0=omit)")} value="20" />
                </div>
              </Form>
              {simResult && (
                <div className="notice" style={{ marginTop: 10 }}>
                  <strong>{copy("模拟总计：", "Simulated Total: ")}{fmtMoney(Number(simResult.total_cents), String(simResult.currency ?? activeCurrency))}</strong> · {copy("人工报价触发：", "Manual Quote: ")}{simResult.manual_quote_required ? copy("是", "Yes") : copy("否", "No")} ·{" "}
                  {(simResult.line_items ?? []).map((l: Row) => `${String(zh ? l.label_zh : (l.label_en ?? l.label_zh))}(${String(l.quantity)}×${fmtMoney(Number(l.unit_cents), String(simResult.currency ?? activeCurrency))}=${fmtMoney(Number(l.amount_cents), String(simResult.currency ?? activeCurrency))})`).join(" | ")}
                </div>
              )}
            </div>

            <div style={{ marginTop: 14 }}>
              {canTranslate ? (
                <BilingualEntityPanel
                  key={String(book.id)}
                  entityType="pricing_book"
                  entityId={String(book.id)}
                  entityLabel={`${copy("价格簿双语显示说明：", "Pricing Book Bilingual Copy: ")}${String(zh ? book.name_zh : (book.name_en ?? book.name_zh))}${copy("（严禁翻译更改货币/数值）", " (translations must preserve currency & numbers)")}`}
                  actor={actor}
                  fields={[
                    { field_key: "name", label: copy("价格簿标题 (Name)", "Schedule Name"), source_text: String(book.name_zh), source_revision: Number(book.current_draft_version ?? 1) },
                    { field_key: "description", label: copy("价格政策与范围说明 (Description)", "Policy & Scope Description"), source_text: String(book.description_zh ?? ""), source_revision: Number(book.current_draft_version ?? 1) },
                  ]}
                />
              ) : (
                <div className="card-soft small muted">
                  {copy(
                    "当前账号仅持财务/定价编辑权限，已保存的基础中英文名称与说明会直接随版本冻结；如需维护公开目录的 AI 润色双语覆盖译文，请由具备翻译权限的管理员（super_admin / reviewer / template_admin）在双语工作台发布。",
                    "Current account holds finance/pricing edit access only; saved base EN/ZH names & notes freeze with the version. Publish bilingual catalog overrides via a translation-eligible role (super_admin / reviewer / template_admin).",
                  )}
                </div>
              )}
            </div>

            <div className="card-soft" style={{ marginTop: 14 }}>
              <strong>{copy("不可变定价发布历史、定时生效撤销与版本对比", "Immutable Publication History, Revocation & Version Diff")}</strong>
              <Table
                headers={[copy("版本", "Version"), copy("状态", "Status"), copy("生效时间 (effective_from)", "Effective At (effective_from)"), copy("范围 / 商业终批", "Scope / Commercial Sign-off"), copy("哈希", "Hash"), copy("发布时间", "Published At"), copy("操作", "Actions")]}
                rows={versions.map((v) => {
                  const isFutureScheduled = v.state === "PUBLISHED" && v.effective_from && new Date(String(v.effective_from)).getTime() > Date.now();
                  return [
                    <span key="v" className="code">v{String(v.version)}</span>,
                    <Tag key="s" tone={v.state === "PUBLISHED" ? (isFutureScheduled ? "blue" : "green") : "gray"}>
                      {isFutureScheduled ? "SCHEDULED" : String(v.state)}
                    </Tag>,
                    <span key="ef" className="small muted">{String(v.effective_from ?? v.published_at)}</span>,
                    <span key="p" className="small">{String(v.publication_scope)} · {v.business_approved ? copy("已商业审批", "Business approved") : copy("沙盒验收态", "Sandbox only")}</span>,
                    <code key="h" className="code">{String(v.content_hash).slice(0, 12)}…</code>,
                    <span key="t" className="small muted">{String(v.published_at)}</span>,
                    canEdit ? (
                      <div key="ops" className="row flexwrap" style={{ gap: 6 }}>
                        <Action
                          sm
                          run={async () => {
                            await request(`/staff/admin/pricing/books/${book.id}/rollback`, "POST", { target_version: Number(v.version) });
                            resetDrafts();
                            setBanner(copy(`已从 v${String(v.version)} 回滚生成新草稿，等待独立复核发布`, `Rolled back from v${String(v.version)} to new draft; awaiting SoD review`));
                            reloadAll();
                          }}
                        >
                          {copy(`回滚至 v${String(v.version)} 为草稿`, `Roll back to v${String(v.version)} Draft`)}
                        </Action>
                        {isFutureScheduled && (
                          <Action
                            sm
                            run={async () => {
                              await request(`/staff/admin/pricing/books/${book.id}/versions/${v.version}/revoke`, "POST", { note: "Revoked before effective_from via PAGE-M22" });
                              resetDrafts();
                              setBanner(copy(`已撤销尚未生效的定时版本 v${String(v.version)}`, `Revoked scheduled version v${String(v.version)}`));
                              reloadAll();
                            }}
                          >
                            {copy("撤销未生效排期", "Revoke Schedule")}
                          </Action>
                        )}
                      </div>
                    ) : null,
                  ];
                })}
                empty={copy("尚未发布冻结版本", "No published frozen versions yet")}
              />

              {versions.length >= 2 && (
                <div style={{ marginTop: 12 }}>
                  <div className="inline-form">
                    <label>
                      <span>{copy("版本差异对比基准", "Base Version")}</span>
                      <select value={diffBaseVer} onChange={(e) => setDiffBaseVer(e.target.value)}>
                        <option value="">{copy("选择版本 A…", "Select version A…")}</option>
                        {versions.map((v) => (
                          <option key={String(v.version)} value={String(v.version)}>v{String(v.version)} ({String(v.state)})</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{copy("对比目标版本", "Target Version")}</span>
                      <select value={diffTargetVer} onChange={(e) => setDiffTargetVer(e.target.value)}>
                        <option value="">{copy("选择版本 B…", "Select version B…")}</option>
                        {versions.map((v) => (
                          <option key={String(v.version)} value={String(v.version)}>v{String(v.version)} ({String(v.state)})</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {verA && verB && (
                    <div style={{ marginTop: 8 }}>
                      <Table
                        headers={[copy("变更字段", "Changed Field"), `v${String(verA.version)}`, `v${String(verB.version)}`]}
                        rows={versionDiffRows.map((d) => [
                          <span key="k" className="code">{d.key}</span>,
                          <span key="a">{d.a}</span>,
                          <strong key="b">{d.b}</strong>,
                        ])}
                        empty={copy("所选两版本费率与规则完全一致", "Selected versions have identical rates and rules")}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          </Panel>
        </>
      )}
        </>
      )}
    </div>
  );
}
