"use client";

import { useState } from "react";
import { BilingualEntityPanel } from "./bilingual-editor";
import { useLocale } from "./i18n-client";
import { Action, ErrorBlock, Panel, request, Table, Tag, useLoad } from "./ui";
import type { Actor } from "../packages/core/common";

type Row = Record<string, any>;

const MODE_OPTIONS = [
  ["actual_weight_kg", "按实际重量（千克）", "Actual weight (kg)"],
  ["volumetric_weight_kg", "按体积重", "Volumetric weight"],
  ["direct_volume_cbm", "按体积（立方米）", "Volume (m³)"],
  ["per_parcel_fixed", "按包裹固定计费", "Flat rate per parcel"],
  ["manual_quote", "人工报价", "Manual quote"],
] as const;

type DraftRegionRule = {
  match_scope: "default" | "delivery_zone" | "province" | "prefecture" | "county";
  target_region_id?: string;
  target_label: string;
  delivery_zone_id?: string;
  rule_kind: "rate" | "blocked" | "restricted_manual";
  is_explicit_exception: boolean;
  first_unit: string;
  extra_step: string;
  first_sell_cny_cents: string;
  extra_sell_cny_cents: string;
  first_cost_cny_cents: string;
  extra_cost_cny_cents: string;
  reason_zh?: string;
};

function fmtCny(cents?: number | null) {
  if (typeof cents !== "number") return "—";
  return `¥${(cents / 100).toFixed(2)}`;
}

function fmtUsd(cents?: number | null) {
  if (typeof cents !== "number") return "—";
  return `$${(cents / 100).toFixed(2)}`;
}

function useMunicipalitySafeRegions() {
  const [provId, setProvId] = useState("");
  const [cityId, setCityId] = useState("");
  const [cntyId, setCntyId] = useState("");
  const provincesLoad = useLoad("/regions/children?level=province&limit=100");
  const provChildrenLoad = useLoad(provId ? `/regions/children?parent_id=${provId}&limit=100` : null);
  const countiesLoad = useLoad(cityId ? `/regions/children?parent_id=${cityId}&limit=100` : null);
  const directChildren: Row[] = provChildrenLoad.data?.items ?? [];
  const prefectures = directChildren.filter((x) => x.level === "prefecture");
  const directCounties = directChildren.filter((x) => x.level === "county");
  const counties: Row[] = cityId ? (countiesLoad.data?.items ?? []) : directCounties;
  const provinces: Row[] = provincesLoad.data?.items ?? [];
  return {
    provId,
    setProvId,
    cityId,
    setCityId,
    cntyId,
    setCntyId,
    provinces,
    prefectures,
    counties,
  };
}

export function AdminShippingRatesDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const overview = useLoad("/staff/admin/freight/overview");
  const [tab, setTab] = useState<"templates" | "fx" | "zones" | "preview">("templates");
  const [bilingualTplId, setBilingualTplId] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  // FX state
  const [fxRate, setFxRate] = useState("7.20");
  const [fxHours, setFxHours] = useState("168");
  const [fxSource, setFxSource] = useState("pboc");

  // Template / Version draft state
  const [targetTemplateId, setTargetTemplateId] = useState("");
  const [tplCode, setTplCode] = useState("");
  const [tplNameZh, setTplNameZh] = useState("");
  const [tplNameEn, setTplNameEn] = useState("");
  const [carrierCode, setCarrierCode] = useState("sf_express");
  const [publicVisible, setPublicVisible] = useState(true);
  const [isDefault, setIsDefault] = useState(false);

  const [billingMode, setBillingMode] = useState<string>("actual_weight_kg");
  const [parcelScope, setParcelScope] = useState<"per_parcel" | "whole_shipment">("per_parcel");
  const [volDivisor, setVolDivisor] = useState("6000");
  const [volPolicy, setVolPolicy] = useState<"volumetric_only" | "max_actual_or_volumetric">("max_actual_or_volumetric");
  const [supportsPickup, setSupportsPickup] = useState(false);
  const [supportsSelfPickup, setSupportsSelfPickup] = useState(false);
  const [handlingSellCny, setHandlingSellCny] = useState("0");
  const [handlingCostCny, setHandlingCostCny] = useState("0");
  const [minChargeSellCny, setMinChargeSellCny] = useState("0");
  const [pickupFeeSellCny, setPickupFeeSellCny] = useState("0");
  const [pickupFeeCostCny, setPickupFeeCostCny] = useState("0");
  const [pickupFeeMode, setPickupFeeMode] = useState<"per_parcel" | "per_shipment">("per_parcel");
  const [selfPickupDiscountCny, setSelfPickupDiscountCny] = useState("0");
  const [maxWeightKg, setMaxWeightKg] = useState("");
  const [maxVolumeCbm, setMaxVolumeCbm] = useState("");
  const [maxSingleEdgeMm, setMaxSingleEdgeMm] = useState("");

  // Rule builder state
  const ruleRegions = useMunicipalitySafeRegions();
  const [ruleScope, setRuleScope] = useState<DraftRegionRule["match_scope"]>("default");
  const [ruleKind, setRuleKind] = useState<DraftRegionRule["rule_kind"]>("rate");
  const [ruleZoneId, setRuleZoneId] = useState("");
  const [ruleExplicitEx, setRuleExplicitEx] = useState(false);
  const [firstUnit, setFirstUnit] = useState("1");
  const [extraStep, setExtraStep] = useState("0.5");
  const [firstSellCny, setFirstSellCny] = useState("800");
  const [extraSellCny, setExtraSellCny] = useState("150");
  const [firstCostCny, setFirstCostCny] = useState("500");
  const [extraCostCny, setExtraCostCny] = useState("100");
  const [ruleReasonZh, setRuleReasonZh] = useState("");
  const [extraRules, setExtraRules] = useState<DraftRegionRule[]>([]);

  // Zone builder state
  const zoneRegions = useMunicipalitySafeRegions();
  const [zoneCode, setZoneCode] = useState("");
  const [zoneNameZh, setZoneNameZh] = useState("");
  const [zoneNameEn, setZoneNameEn] = useState("");
  const [zonePriority, setZonePriority] = useState("100");
  const [zoneMembers, setZoneMembers] = useState<Array<{ region_id: string; label: string }>>([]);

  // Preview state
  const previewRegions = useMunicipalitySafeRegions();
  const [previewTplId, setPreviewTplId] = useState("");
  const [previewWeightKg, setPreviewWeightKg] = useState("1.5");
  const [previewDims, setPreviewDims] = useState({ l: "40", w: "30", h: "25" });
  const [previewPickup, setPreviewPickup] = useState(false);
  const [previewSelfPickup, setPreviewSelfPickup] = useState(false);
  const [previewResult, setPreviewResult] = useState<Row | null>(null);

  const templates: Row[] = overview.data?.templates ?? [];
  const zones: Row[] = overview.data?.zones ?? [];
  const fxRates: Row[] = overview.data?.fx_rates ?? [];
  const snapshots: Row[] = overview.data?.recent_snapshots ?? [];
  const canReadCost = Boolean(overview.data?.can_read_cost);

  function buildVersionPayload() {
    const baseRule: DraftRegionRule = {
      match_scope: "default",
      target_label: copy("全区兜底默认规则", "Default fallback rule"),
      rule_kind: billingMode === "manual_quote" ? "restricted_manual" : "rate",
      is_explicit_exception: false,
      first_unit: firstUnit,
      extra_step: extraStep,
      first_sell_cny_cents: firstSellCny,
      extra_sell_cny_cents: extraSellCny,
      first_cost_cny_cents: firstCostCny,
      extra_cost_cny_cents: extraCostCny,
      reason_zh: ruleReasonZh || undefined,
    };
    const combinedRules = extraRules.some((r) => r.match_scope === "default") ? extraRules : [baseRule, ...extraRules];
    return {
      billing_mode: billingMode,
      parcel_scope: parcelScope,
      volumetric_divisor: billingMode === "volumetric_weight_kg" ? Number(volDivisor) : undefined,
      volumetric_weight_policy: volPolicy,
      supports_pickup: supportsPickup,
      supports_self_pickup: supportsSelfPickup,
      handling_fee_sell_cny_cents: Number(handlingSellCny) || 0,
      handling_fee_cost_cny_cents: Number(handlingCostCny) || 0,
      min_charge_sell_cny_cents: Number(minChargeSellCny) || 0,
      pickup_fee_sell_cny_cents: Number(pickupFeeSellCny) || 0,
      pickup_fee_cost_cny_cents: Number(pickupFeeCostCny) || 0,
      pickup_fee_mode: pickupFeeMode,
      self_pickup_discount_cny_cents: Number(selfPickupDiscountCny) || 0,
      max_weight_kg: maxWeightKg.trim() || undefined,
      max_volume_cbm: maxVolumeCbm.trim() || undefined,
      max_single_edge_mm: maxSingleEdgeMm.trim() ? Number(maxSingleEdgeMm) : undefined,
      rules: combinedRules.map((r) => ({
        match_scope: r.match_scope,
        target_region_id: r.target_region_id,
        delivery_zone_id: r.delivery_zone_id,
        rule_kind: r.rule_kind,
        is_explicit_exception: r.is_explicit_exception,
        reason_zh: r.reason_zh,
        ...(r.rule_kind === "rate"
          ? {
              first_unit: r.first_unit,
              extra_step: r.extra_step,
              first_sell_cny_cents: Number(r.first_sell_cny_cents),
              extra_sell_cny_cents: Number(r.extra_sell_cny_cents),
              first_cost_cny_cents: Number(r.first_cost_cny_cents),
              extra_cost_cny_cents: Number(r.extra_cost_cny_cents),
            }
          : {}),
      })),
    };
  }

  return (
    <div className="stack">
      <section className="panel">
        <div className="card-head">
          <div>
            <h1>{copy("运费费率", "Shipping rates")}</h1>
            <p className="muted">
              {copy("维护计费模板、区域规则和汇率，试算后再发布。", "Manage rate templates, regional rules and exchange rates. Preview a quote before publishing.")}
            </p>
          </div>
          <div className="actions">
            <button type="button" className={tab === "templates" ? "button primary" : "button"} onClick={() => setTab("templates")}>{copy("模板与版本", "Templates and versions")}</button>
            <button type="button" className={tab === "fx" ? "button primary" : "button"} onClick={() => setTab("fx")}>{copy("汇率锁定", "Exchange rates")}</button>
            <button type="button" className={tab === "zones" ? "button primary" : "button"} onClick={() => setTab("zones")}>{copy("区域组与快照", "Regional groups and snapshots")}</button>
            <button type="button" className={tab === "preview" ? "button primary" : "button"} onClick={() => setTab("preview")}>{copy("运费试算", "Rate preview")}</button>
          </div>
        </div>
        {overview.error && <ErrorBlock error={overview.error} />}
        {err && <ErrorBlock error={err} />}
        {banner && <div className="notice">{banner}</div>}
      </section>

      {tab === "templates" && (
        <>
          <Panel title={copy("运费模板草稿", "Draft shipping template")}>
            <div className="grid cols3 form">
              <label>
                {copy("操作", "Action")}
                <select value={targetTemplateId} onChange={(e) => setTargetTemplateId(e.target.value)}>
                  <option value="">{copy("新建模板", "Create template")}</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>{copy(`创建新版本 · ${t.name_zh}`, `New revision · ${t.name_en}`)}</option>
                  ))}
                </select>
              </label>
              {!targetTemplateId && (
                <>
                  <label>{copy("模板编码", "Template code")}<input value={tplCode} onChange={(e) => setTplCode(e.target.value.toUpperCase())} placeholder="DOM_ACTUAL_KG" /></label>
                  <label>{copy("中文名称", "Chinese name")}<input value={tplNameZh} onChange={(e) => setTplNameZh(e.target.value)} placeholder={copy("国内标准实重运费", "Chinese display name")} /></label>
                </>
              )}
            </div>

            {!targetTemplateId && (
              <div className="grid cols3 form">
                <label>{copy("英文名称", "English name")}<input value={tplNameEn} onChange={(e) => setTplNameEn(e.target.value)} placeholder="Domestic Standard Weight" /></label>
                <label>{copy("承运商编码", "Carrier code")}<input value={carrierCode} onChange={(e) => setCarrierCode(e.target.value)} /></label>
                <div className="actions">
                  <label className="check"><input type="checkbox" checked={publicVisible} onChange={(e) => setPublicVisible(e.target.checked)} /><span>{copy("公开试算器可见", "Show in public calculator")}</span></label>
                  <label className="check"><input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} /><span>{copy("发布后设为默认模板", "Make default on publication")}</span></label>
                </div>
              </div>
            )}

            <div className="grid cols4 form">
              <label>
                {copy("计费模式", "Billing method")}
                <select value={billingMode} onChange={(e) => setBillingMode(e.target.value)}>
                  {MODE_OPTIONS.map(([val, zh, en]) => <option key={val} value={val}>{copy(zh, en)}</option>)}
                </select>
              </label>
              <label>
                {copy("计费范围", "Billing scope")}
                <select value={parcelScope} onChange={(e) => setParcelScope(e.target.value as "per_parcel" | "whole_shipment")}>
                  <option value="per_parcel">{copy("逐包计费", "Per parcel")}</option>
                  <option value="whole_shipment">{copy("整票计费", "Per shipment")}</option>
                </select>
              </label>
              {billingMode === "volumetric_weight_kg" && (
                <>
                  <label>{copy("体积重换算系数", "Volumetric divisor")}<input value={volDivisor} onChange={(e) => setVolDivisor(e.target.value)} /></label>
                  <label>
                    {copy("重量取值", "Weight selection")}
                    <select value={volPolicy} onChange={(e) => setVolPolicy(e.target.value as any)}>
                      <option value="max_actual_or_volumetric">{copy("取实重与体积重大者", "Greater of actual and volumetric weight")}</option>
                      <option value="volumetric_only">{copy("仅按体积重", "Volumetric weight only")}</option>
                    </select>
                  </label>
                </>
              )}
            </div>

            <div className="grid cols4 form">
              <label>{copy("操作费售价（分）", "Handling price (CNY cents)")}<input value={handlingSellCny} onChange={(e) => setHandlingSellCny(e.target.value)} /></label>
              <label>{copy("操作费成本（分）", "Handling cost (CNY cents)")}<input value={handlingCostCny} onChange={(e) => setHandlingCostCny(e.target.value)} /></label>
              <label>{copy("每票最低收费（分）", "Minimum shipment charge (CNY cents)")}<input value={minChargeSellCny} onChange={(e) => setMinChargeSellCny(e.target.value)} /></label>
              <label>{copy("自提减免（分）", "Self-pickup discount (CNY cents)")}<input value={selfPickupDiscountCny} onChange={(e) => setSelfPickupDiscountCny(e.target.value)} /></label>
            </div>

            <div className="grid cols4 form">
              <label>{copy("上门取件售价（分）", "Pickup price (CNY cents)")}<input value={pickupFeeSellCny} onChange={(e) => setPickupFeeSellCny(e.target.value)} /></label>
              <label>{copy("上门取件成本（分）", "Pickup cost (CNY cents)")}<input value={pickupFeeCostCny} onChange={(e) => setPickupFeeCostCny(e.target.value)} /></label>
              <label>
                {copy("取件费计费方式", "Pickup fee basis")}
                <select value={pickupFeeMode} onChange={(e) => setPickupFeeMode(e.target.value as any)}>
                  <option value="per_parcel">{copy("逐包计收", "Per parcel")}</option>
                  <option value="per_shipment">{copy("按单计收", "Per shipment")}</option>
                </select>
              </label>
              <div className="actions">
                <label className="check"><input type="checkbox" checked={supportsPickup} onChange={(e) => setSupportsPickup(e.target.checked)} /><span>{copy("启用上门取件", "Enable carrier pickup")}</span></label>
                <label className="check"><input type="checkbox" checked={supportsSelfPickup} onChange={(e) => setSupportsSelfPickup(e.target.checked)} /><span>{copy("启用自提", "Enable self-pickup")}</span></label>
              </div>
            </div>

            <div className="grid cols3 form">
              <label>{copy("重量上限（千克）", "Maximum weight (kg)")}<input value={maxWeightKg} onChange={(e) => setMaxWeightKg(e.target.value)} placeholder={copy("留空不限", "Leave blank for no limit")} /></label>
              <label>{copy("体积上限（立方米）", "Maximum volume (m³)")}<input value={maxVolumeCbm} onChange={(e) => setMaxVolumeCbm(e.target.value)} placeholder={copy("留空不限", "Leave blank for no limit")} /></label>
              <label>{copy("单边长度上限（毫米）", "Maximum side length (mm)")}<input value={maxSingleEdgeMm} onChange={(e) => setMaxSingleEdgeMm(e.target.value)} placeholder={copy("留空不限", "Leave blank for no limit")} /></label>
            </div>

            <h3>{copy("区域计费规则", "Regional rate rules")}</h3>
            <div className="grid cols4 form">
              <label>
                {copy("适用范围", "Applies to")}
                <select value={ruleScope} onChange={(e) => setRuleScope(e.target.value as DraftRegionRule["match_scope"])}>
                  <option value="default">{copy("默认规则", "Default")}</option>
                  <option value="delivery_zone">{copy("区域组", "Regional group")}</option>
                  <option value="province">{copy("省级", "Province")}</option>
                  <option value="prefecture">{copy("地市级", "City")}</option>
                  <option value="county">{copy("区县级", "District")}</option>
                </select>
              </label>
              <label>
                {copy("规则类型", "Rule type")}
                <select value={ruleKind} onChange={(e) => setRuleKind(e.target.value as DraftRegionRule["rule_kind"])}>
                  <option value="rate">{copy("正常计费", "Apply rate")}</option>
                  <option value="blocked">{copy("区域禁运", "Block shipping")}</option>
                  <option value="restricted_manual">{copy("转人工报价", "Manual quote required")}</option>
                </select>
              </label>
              {ruleScope === "delivery_zone" && (
                <label>
                  {copy("选择区域组", "Choose regional group")}
                  <select value={ruleZoneId} onChange={(e) => setRuleZoneId(e.target.value)}>
                    <option value="">{copy("请选择区域组", "Choose a group")}</option>
                    {zones.map((z) => <option key={z.id} value={z.id}>{z.code} — {isZh ? z.name_zh : (z.name_en ?? z.name_zh)}</option>)}
                  </select>
                </label>
              )}
              <div className="actions">
                <label className="check">
                  <input type="checkbox" checked={ruleExplicitEx} onChange={(e) => setRuleExplicitEx(e.target.checked)} />
                  <span>{copy("允许例外并覆盖上级禁运", "Override parent restriction")}</span>
                </label>
              </div>
            </div>

            {["province", "prefecture", "county"].includes(ruleScope) && (
              <div className="grid cols3 form">
                <label>
                  {copy("省份", "Province")}
                  <select value={ruleRegions.provId} onChange={(e) => { ruleRegions.setProvId(e.target.value); ruleRegions.setCityId(""); ruleRegions.setCntyId(""); }}>
                    <option value="">{copy("选择省份", "Choose province")}</option>
                    {ruleRegions.provinces.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
                  </select>
                </label>
                <label>
                  {copy("目标城市", "Target city")}
                  <select value={ruleRegions.cityId} disabled={!ruleRegions.provId || ruleRegions.prefectures.length === 0} onChange={(e) => { ruleRegions.setCityId(e.target.value); ruleRegions.setCntyId(""); }}>
                    <option value="">{ruleRegions.prefectures.length === 0 && ruleRegions.provId ? copy("— 直辖市 —", "— Municipality —") : copy("选择城市", "Choose city")}</option>
                    {ruleRegions.prefectures.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
                  </select>
                </label>
                <label>
                  {copy("区县", "District")}
                  <select value={ruleRegions.cntyId} disabled={!ruleRegions.provId || (ruleRegions.prefectures.length > 0 && !ruleRegions.cityId)} onChange={(e) => ruleRegions.setCntyId(e.target.value)}>
                    <option value="">{copy("选择区县", "Choose district")}</option>
                    {ruleRegions.counties.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
                  </select>
                </label>
              </div>
            )}

            <div className="grid cols4 form">
              <label>{copy("首阶单位量", "First-tier units")}<input value={firstUnit} onChange={(e) => setFirstUnit(e.target.value)} /></label>
              <label>{copy("续阶单位量", "Additional units")}<input value={extraStep} onChange={(e) => setExtraStep(e.target.value)} /></label>
              <label>{copy("首阶售价（分）", "First-tier price (CNY cents)")}<input value={firstSellCny} onChange={(e) => setFirstSellCny(e.target.value)} /></label>
              <label>{copy("续阶售价（分）", "Additional price (CNY cents)")}<input value={extraSellCny} onChange={(e) => setExtraSellCny(e.target.value)} /></label>
            </div>
            <div className="grid cols3 form">
              <label>{copy("首阶成本（分）", "First-tier cost (CNY cents)")}<input value={firstCostCny} onChange={(e) => setFirstCostCny(e.target.value)} /></label>
              <label>{copy("续阶成本（分）", "Additional cost (CNY cents)")}<input value={extraCostCny} onChange={(e) => setExtraCostCny(e.target.value)} /></label>
              <label>{copy("限制说明", "Restriction note")}<input value={ruleReasonZh} onChange={(e) => setRuleReasonZh(e.target.value)} placeholder={copy("选填原因", "Optional reason")} /></label>
            </div>

            <div className="actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  setErr(null);
                  let targetRegionId: string | undefined;
                  let targetLabel = copy("全区默认", "Default zone");
                  if (ruleScope === "province") targetRegionId = ruleRegions.provId || undefined;
                  if (ruleScope === "prefecture") targetRegionId = ruleRegions.cityId || undefined;
                  if (ruleScope === "county") targetRegionId = ruleRegions.cntyId || undefined;
                  if (["province", "prefecture", "county"].includes(ruleScope)) {
                    if (!targetRegionId) {
                      setErr(copy("请先选择对应层级的目标行政区。", "Select a target region at the chosen level first."));
                      return;
                    }
                    const found = [...ruleRegions.provinces, ...ruleRegions.prefectures, ...ruleRegions.counties].find((x) => x.id === targetRegionId);
                    targetLabel = (isZh ? found?.name_zh : (found?.name_en ?? found?.name_zh)) ?? targetRegionId;
                  } else if (ruleScope === "delivery_zone") {
                    if (!ruleZoneId) {
                      setErr(copy("请选择区域组。", "Select a regional group."));
                      return;
                    }
                    targetLabel = zones.find((z) => z.id === ruleZoneId)?.code ?? ruleZoneId;
                  }
                  setExtraRules((prev) => [
                    ...prev,
                    {
                      match_scope: ruleScope,
                      target_region_id: targetRegionId,
                      target_label: targetLabel,
                      delivery_zone_id: ruleScope === "delivery_zone" ? ruleZoneId : undefined,
                      rule_kind: ruleKind,
                      is_explicit_exception: ruleExplicitEx,
                      first_unit: firstUnit,
                      extra_step: extraStep,
                      first_sell_cny_cents: firstSellCny,
                      extra_sell_cny_cents: extraSellCny,
                      first_cost_cny_cents: firstCostCny,
                      extra_cost_cny_cents: extraCostCny,
                      reason_zh: ruleReasonZh || undefined,
                    },
                  ]);
                }}
              >
                {copy(`追加该条区域规则到草稿列表 (${extraRules.length})`, `Add regional rule to draft (${extraRules.length})`)}
              </button>

              {extraRules.length > 0 && (
                <button type="button" className="button" onClick={() => setExtraRules([])}>{copy("清空追加规则", "Clear extra rules")}</button>
              )}

              <Action
                primary
                run={async () => {
                  setErr(null);
                  try {
                    const verPayload = buildVersionPayload();
                    if (targetTemplateId) {
                      const ver = await request(`/staff/admin/freight/templates/${targetTemplateId}/versions`, "POST", verPayload);
                      setBanner(
                        copy(
                          `已为模板追加 v${ver.version} 草稿。`,
                          `Added draft v${ver.version} to template.`,
                        ),
                      );
                    } else {
                      const created = await request("/staff/admin/freight/templates", "POST", {
                        code: tplCode,
                        name_zh: tplNameZh,
                        name_en: tplNameEn,
                        carrier_code: carrierCode,
                        carrier_name_zh: carrierCode,
                        carrier_name_en: carrierCode,
                        public_visible: publicVisible,
                        is_default: isDefault,
                        initial_version: verPayload,
                      });
                      setBanner(
                        copy(
                          `已创建运费模板 ${created.template.code}（v1 草稿）。`,
                          `Created shipping template ${created.template.code} (v1 draft).`,
                        ),
                      );
                    }
                    overview.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : "Failed to save draft");
                  }
                }}
              >
                {targetTemplateId ? copy("保存为新版本草稿 (v2+)", "Save new revision draft (v2+)") : copy("创建模板与 v1 草稿", "Create template & v1 draft")}
              </Action>
            </div>

            {extraRules.length > 0 && (
              <Table
                headers={[copy("层级", "Scope"), copy("目标", "Target"), copy("类型", "Kind"), copy("显式例外", "Override"), copy("首阶/续阶销售", "First / Extra Price")]}
                rows={extraRules.map((r) => [
                  r.match_scope,
                  r.target_label,
                  r.rule_kind,
                  r.is_explicit_exception ? copy("是", "Yes") : copy("否", "No"),
                  r.rule_kind === "rate" ? copy(`${r.first_sell_cny_cents}/${r.extra_sell_cny_cents} 分`, `${r.first_sell_cny_cents}/${r.extra_sell_cny_cents} cents`) : (r.reason_zh ?? "—"),
                ])}
              />
            )}
          </Panel>

          <Panel title={copy(`运费模板与不可变版本台账 (${templates.length})`, `Shipping Templates & Immutable Versions (${templates.length})`)}>
            <Table
              headers={[copy("编码", "Code"), copy("名称", "Name"), copy("计费模式 / 粒度", "Method / Scope"), copy("开关状态", "Flags"), copy("版本列表与双人发布", "Versions & SoD Publish")]}
              rows={templates.map((t) => [
                t.code,
                `${t.name_zh} / ${t.name_en}`,
                `${t.billing_mode} · ${t.parcel_scope}${t.volumetric_divisor ? ` (/${t.volumetric_divisor})` : ""}`,
                copy(
                  `取件=${t.supports_pickup ? "开" : "关"} · 自提=${t.supports_self_pickup ? "开" : "关"} · 默认=${t.is_default ? "是" : "否"}`,
                  `Pickup=${t.supports_pickup ? "on" : "off"} · Self-pickup=${t.supports_self_pickup ? "on" : "off"} · Default=${t.is_default ? "yes" : "no"}`,
                ),
                <div key={t.id} className="actions">
                  {(t.versions ?? []).map((v: Row) => (
                    <span key={v.id} className="actions">
                      <Tag tone={v.status === "published" ? "green" : v.status === "draft" ? "yellow" : "gray"}>
                        v{v.version} {v.status}
                      </Tag>
                      {v.status === "draft" && (
                        <>
                          <Action
                            run={async () => {
                              await request(`/staff/admin/freight/versions/${v.id}/submit`, "POST", {});
                              setBanner(
                                copy(
                                  `已提交 ${t.code} v${v.version} 待独立复核发布。`,
                                  `Submitted ${t.code} v${v.version} for independent review.`,
                                ),
                              );
                              overview.reload();
                            }}
                          >
                            {copy("提交复核", "Submit for review")}
                          </Action>
                          <Action
                            primary
                            run={async () => {
                              await request(`/staff/admin/freight/versions/${v.id}/publish`, "POST", {});
                              setBanner(copy(`已发布 ${t.code} v${v.version}。`, `Published ${t.code} v${v.version}.`));
                              overview.reload();
                            }}
                          >
                            {copy("SoD 发布", "SoD Publish")}
                          </Action>
                        </>
                      )}
                    </span>
                  ))}
                </div>,
              ])}
            />
          </Panel>

          {templates.length > 0 && (() => {
            const activeTpl = templates.find((t) => String(t.id) === bilingualTplId) ?? templates[0];
            if (!activeTpl) return null;
            return (
              <div className="stack" style={{ gap: 8 }}>
                <label className="row" style={{ gap: 8, alignItems: "center" }}>
                  <span className="small muted">{copy("选择需翻译的运费模板", "Template for bilingual overlay")}</span>
                  <select value={String(activeTpl.id)} onChange={(e) => setBilingualTplId(e.target.value)}>
                    {templates.map((t) => (
                      <option key={String(t.id)} value={String(t.id)}>
                        {t.code} · {isZh ? t.name_zh : (t.name_en ?? t.name_zh)}
                      </option>
                    ))}
                  </select>
                </label>
                <BilingualEntityPanel
                  key={String(activeTpl.id)}
                  entityType="freight_rate_template"
                  entityId={String(activeTpl.id)}
                  entityLabel={`${String(activeTpl.code)} · ${String(isZh ? (activeTpl.name_zh ?? "") : (activeTpl.name_en ?? activeTpl.name_zh ?? ""))}`}
                  purposeCode="KNOWLEDGE_TRANSLATION_DRAFT"
                  actor={actor}
                  fields={[
                    {
                      field_key: "name",
                      label: copy("模板名称", "Template name"),
                      source_text: String(activeTpl.name_zh ?? ""),
                    },
                    {
                      field_key: "carrier_name",
                      label: copy("承运商名称", "Carrier name"),
                      source_text: String(activeTpl.carrier_name_zh ?? ""),
                    },
                    ...(activeTpl.notes_zh
                      ? [
                          {
                            field_key: "notes",
                            label: copy("说明备注", "Notes"),
                            source_text: String(activeTpl.notes_zh),
                          },
                        ]
                      : []),
                  ]}
                />
              </div>
            );
          })()}
        </>
      )}

      {tab === "fx" && (
        <Panel title={copy("CNY → USD 汇率表与有效期管理（过期禁止折算）", "CNY → USD Exchange Rates & Expiry (No Expired Conversion)")}>
          <div className="grid cols3 form">
            <label>{copy("CNY / 1 USD 汇率", "CNY per 1 USD")}<input value={fxRate} onChange={(e) => setFxRate(e.target.value)} /></label>
            <label>{copy("有效小时数", "Valid hours")}<input type="number" min={1} max={8760} value={fxHours} onChange={(e) => setFxHours(e.target.value)} /></label>
            <label>{copy("来源说明", "Rate source")}<input value={fxSource} onChange={(e) => setFxSource(e.target.value)} /></label>
          </div>
          <div className="actions">
            <Action
              primary
              run={async () => {
                setErr(null);
                try {
                  const expiresAt = new Date(Date.now() + (Number(fxHours) || 168) * 3600_000).toISOString();
                  await request("/staff/admin/freight/fx-rates", "POST", {
                    cny_per_usd: fxRate,
                    source: fxSource,
                    expires_at: expiresAt,
                  });
                  setBanner(
                    copy(
                      `已发布有效 CNY/USD 汇率：1 USD = ${fxRate} CNY`,
                      `Published active CNY/USD rate: 1 USD = ${fxRate} CNY`,
                    ),
                  );
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to publish FX rate");
                }
              }}
            >
              {copy("发布并生效新汇率（需 MFA）", "Publish Active FX Rate (MFA)")}
            </Action>
          </div>
          <Table
            headers={[copy("币对", "Pair"), "1 USD = CNY", copy("来源", "Source"), copy("状态", "Status"), copy("有效期至", "Expires At")]}
            rows={fxRates.map((r) => [
              r.pair,
              r.cny_per_usd,
              r.source,
              <Tag key={r.id} tone={r.status === "active" ? "green" : "gray"}>{r.status}</Tag>,
              new Date(r.expires_at).toLocaleString(isZh ? "zh-CN" : "en-US"),
            ])}
          />
        </Panel>
      )}

      {tab === "zones" && (
        <div className="stack">
          <Panel title={copy("新建区域组（按稳定区域键绑定省/市/区县）", "Create Regional Group (Province / City / District)")}>
            <div className="grid cols4 form">
              <label>{copy("区域组编码", "Group code")}<input value={zoneCode} onChange={(e) => setZoneCode(e.target.value.toUpperCase())} placeholder="ZONE_JZH" /></label>
              <label>{copy("中文名称", "Chinese name")}<input value={zoneNameZh} onChange={(e) => setZoneNameZh(e.target.value)} placeholder={copy("江浙沪经济区", "Chinese zone name")} /></label>
              <label>{copy("英文名称", "English name")}<input value={zoneNameEn} onChange={(e) => setZoneNameEn(e.target.value)} placeholder="JZH Metro Zone" /></label>
              <label>{copy("优先级（越小越高）", "Priority (lower = higher)")}<input type="number" min={1} value={zonePriority} onChange={(e) => setZonePriority(e.target.value)} /></label>
            </div>
            <div className="grid cols3 form">
              <label>
                {copy("省份", "Province")}
                <select value={zoneRegions.provId} onChange={(e) => { zoneRegions.setProvId(e.target.value); zoneRegions.setCityId(""); zoneRegions.setCntyId(""); }}>
                  <option value="">{copy("选择省份", "Choose province")}</option>
                  {zoneRegions.provinces.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
                </select>
              </label>
              <label>
                {copy("城市", "City")}
                <select value={zoneRegions.cityId} disabled={!zoneRegions.provId || zoneRegions.prefectures.length === 0} onChange={(e) => { zoneRegions.setCityId(e.target.value); zoneRegions.setCntyId(""); }}>
                  <option value="">{zoneRegions.prefectures.length === 0 && zoneRegions.provId ? copy("— 直辖市 —", "— Municipality —") : copy("选择城市", "Choose city")}</option>
                  {zoneRegions.prefectures.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
                </select>
              </label>
              <label>
                {copy("区县", "District")}
                <select value={zoneRegions.cntyId} disabled={!zoneRegions.provId || (zoneRegions.prefectures.length > 0 && !zoneRegions.cityId)} onChange={(e) => zoneRegions.setCntyId(e.target.value)}>
                  <option value="">{copy("选择区县", "Choose district")}</option>
                  {zoneRegions.counties.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
                </select>
              </label>
            </div>
            <div className="actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  const id = zoneRegions.cntyId || zoneRegions.cityId || zoneRegions.provId;
                  if (!id) return;
                  const p = zoneRegions.provinces.find((x) => x.id === zoneRegions.provId);
                  const c = zoneRegions.prefectures.find((x) => x.id === zoneRegions.cityId);
                  const d = zoneRegions.counties.find((x) => x.id === zoneRegions.cntyId);
                  const label = [p, c, d]
                    .filter(Boolean)
                    .map((x) => (isZh ? x?.name_zh : (x?.name_en ?? x?.name_zh)))
                    .filter(Boolean)
                    .join("/");
                  setZoneMembers((prev) => prev.some((m) => m.region_id === id) ? prev : [...prev, { region_id: id, label }]);
                }}
              >
                {copy(`添加选中区划成员 (${zoneMembers.length})`, `Add selected region (${zoneMembers.length})`)}
              </button>
              <Action
                primary
                run={async () => {
                  setErr(null);
                  try {
                    const created = await request("/staff/admin/freight/zones", "POST", {
                      code: zoneCode,
                      name_zh: zoneNameZh,
                      name_en: zoneNameEn,
                      priority: Number(zonePriority) || 100,
                      members: zoneMembers.map((m) => ({ region_id: m.region_id })),
                    });
                    setBanner(
                      copy(
                        `已创建区域组 ${created.code} (${created.members.length} 个区划)。`,
                        `Created regional group ${created.code} (${created.members.length} regions).`,
                      ),
                    );
                    setZoneMembers([]);
                    overview.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : "Failed to create zone");
                  }
                }}
              >
                {copy("创建区域组（需 MFA）", "Create Group (MFA)")}
              </Action>
            </div>
            {zoneMembers.length > 0 && (
              <p className="muted">
                {copy("待绑定成员：", "Pending regions: ")}{zoneMembers.map((m) => m.label).join(isZh ? "，" : ", ")}
              </p>
            )}
          </Panel>

          <Panel title={copy(`区域组定义 (${zones.length})`, `Regional Groups (${zones.length})`)}>
            <Table
              headers={[copy("区域组代码", "Group Code"), copy("名称", "Name"), copy("优先级", "Priority"), copy("成员区划数量", "Member Count")]}
              rows={zones.map((z) => [z.code, `${z.name_zh} / ${z.name_en}`, String(z.priority), String((z.members ?? []).length)])}
            />
          </Panel>
          <Panel title={copy(`最近运费计算不可变快照 (${snapshots.length})`, `Recent Immutable Rate Snapshots (${snapshots.length})`)}>
            <Table
              headers={[copy("类型", "Kind"), copy("模式", "Method"), copy("销售 (CNY / USD)", "Sell (CNY / USD)"), ...(canReadCost ? [copy("成本 (CNY / USD)", "Cost (CNY / USD)"), copy("毛利 (CNY)", "Margin (CNY)")] : []), copy("锁定汇率", "Locked FX")]}
              rows={snapshots.map((s) => [
                s.quote_kind,
                s.billing_mode,
                `${fmtCny(s.sell_cny_cents)} / ${fmtUsd(s.sell_usd_cents)}`,
                ...(canReadCost
                  ? [`${fmtCny(s.cost_cny_cents)} / ${fmtUsd(s.cost_usd_cents)}`, fmtCny(s.gross_margin_cny_cents)]
                  : []),
                s.fx_cny_per_usd ?? "—",
              ])}
            />
          </Panel>
        </div>
      )}

      {tab === "preview" && (
        <Panel title={copy("后台内部试算检验（支持私有模板；成本/毛利仅对具备 logistics.cost_read 权限账号可见）", "Internal Rate Preview (Private Templates Supported; Cost/Margin Requires logistics.cost_read)")}>
          <div className="grid cols4 form">
            <label>
              {copy("模板", "Template")}
              <select value={previewTplId || (templates[0]?.id ?? "")} onChange={(e) => setPreviewTplId(e.target.value)}>
                {templates.map((t) => <option key={t.id} value={t.id}>{t.code} — {isZh ? t.name_zh : (t.name_en ?? t.name_zh)}</option>)}
              </select>
            </label>
            <label>
              {copy("省份", "Province")}
              <select value={previewRegions.provId} onChange={(e) => { previewRegions.setProvId(e.target.value); previewRegions.setCityId(""); previewRegions.setCntyId(""); }}>
                <option value="">{copy("选择省份", "Choose province")}</option>
                {previewRegions.provinces.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
              </select>
            </label>
            <label>
              {copy("地级市", "City")}
              <select value={previewRegions.cityId} disabled={!previewRegions.provId || previewRegions.prefectures.length === 0} onChange={(e) => { previewRegions.setCityId(e.target.value); previewRegions.setCntyId(""); }}>
                <option value="">{previewRegions.prefectures.length === 0 && previewRegions.provId ? copy("— 直辖市 —", "— Municipality —") : copy("选择城市", "Choose city")}</option>
                {previewRegions.prefectures.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
              </select>
            </label>
            <label>
              {copy("区县", "District")}
              <select value={previewRegions.cntyId} disabled={!previewRegions.provId || (previewRegions.prefectures.length > 0 && !previewRegions.cityId)} onChange={(e) => previewRegions.setCntyId(e.target.value)}>
                <option value="">{copy("选择区县", "Choose district")}</option>
                {previewRegions.counties.map((r) => <option key={r.id} value={r.id}>{isZh ? r.name_zh : (r.name_en ?? r.name_zh)}</option>)}
              </select>
            </label>
          </div>
          <div className="grid cols4 form">
            <label>{copy("实重 (kg)", "Weight (kg)")}<input value={previewWeightKg} onChange={(e) => setPreviewWeightKg(e.target.value)} /></label>
            <label>{copy("长 (cm)", "Length (cm)")}<input value={previewDims.l} onChange={(e) => setPreviewDims((d) => ({ ...d, l: e.target.value }))} /></label>
            <label>{copy("宽 (cm)", "Width (cm)")}<input value={previewDims.w} onChange={(e) => setPreviewDims((d) => ({ ...d, w: e.target.value }))} /></label>
            <label>{copy("高 (cm)", "Height (cm)")}<input value={previewDims.h} onChange={(e) => setPreviewDims((d) => ({ ...d, h: e.target.value }))} /></label>
          </div>
          <div className="actions">
            <label className="check"><input type="checkbox" checked={previewPickup} onChange={(e) => { setPreviewPickup(e.target.checked); if (e.target.checked) setPreviewSelfPickup(false); }} /><span>{copy("上门取件", "Carrier pickup")}</span></label>
            <label className="check"><input type="checkbox" checked={previewSelfPickup} onChange={(e) => { setPreviewSelfPickup(e.target.checked); if (e.target.checked) setPreviewPickup(false); }} /><span>{copy("自提", "Self-pickup")}</span></label>
            <Action
              primary
              run={async () => {
                setErr(null);
                try {
                  const tplId = previewTplId || templates[0]?.id;
                  const res = await request("/staff/admin/freight/calculate", "POST", {
                    template_id: tplId,
                    province_id: previewRegions.provId || undefined,
                    prefecture_id: previewRegions.cityId || undefined,
                    county_id: previewRegions.cntyId || undefined,
                    pickup_requested: previewPickup,
                    self_pickup_requested: previewSelfPickup,
                    parcels: [{ weight_kg: previewWeightKg, length_cm: previewDims.l, width_cm: previewDims.w, height_cm: previewDims.h }],
                  });
                  setPreviewResult(res);
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to calculate");
                }
              }}
            >
              {copy("运行试算", "Run Preview")}
            </Action>
          </div>
          {previewResult && (
            <div className="panel">
              <p>
                {copy("应收：", "Quoted charge: ")}{fmtCny(previewResult.sell_cny_cents)} / {fmtUsd(previewResult.sell_usd_cents)}
                {typeof previewResult.cost_cny_cents === "number" && (
                  <> · {copy("成本：", "Cost: ")}{fmtCny(previewResult.cost_cny_cents)} ({fmtUsd(previewResult.cost_usd_cents)}) · {copy("毛利：", "Margin: ")}{fmtCny(previewResult.gross_margin_cny_cents)}</>
                )}
              </p>
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}
