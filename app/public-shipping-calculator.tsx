"use client";

import { useState } from "react";
import { Action, ErrorBlock, Panel, request, Table, Tag, useLoad } from "./ui";
import { useLocale } from "./i18n-client";

type Row = Record<string, any>;

const MODE_LABELS: Record<string, { zh: string; en: string }> = {
  actual_weight_kg: { zh: "按实际重量 (kg)", en: "Actual Weight (kg)" },
  volumetric_weight_kg: { zh: "按体积重 (L×W×H / 抛比)", en: "Volumetric Weight (L×W×H / Divisor)" },
  direct_volume_cbm: { zh: "按直接方数 (m³)", en: "Direct Volume (m³)" },
  per_parcel_fixed: { zh: "按包裹计费", en: "Per Parcel Fixed" },
  manual_quote: { zh: "人工报价", en: "Manual Quote" },
};

function fmtCny(cents: number) {
  return `¥${(cents / 100).toFixed(2)}`;
}

function fmtUsd(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

export function PublicShippingCalculator() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const tplLoad = useLoad("/public/shipping-rates/templates");
  const templates: Row[] = tplLoad.data?.templates ?? [];

  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const activeTemplate = templates.find((t) => t.template_id === selectedTemplateId) ?? templates[0] ?? null;

  const [provinceId, setProvinceId] = useState("");
  const [prefectureId, setPrefectureId] = useState("");
  const [countyId, setCountyId] = useState("");
  const provincesLoad = useLoad("/regions/children?level=province&limit=100");
  const provinceChildrenLoad = useLoad(provinceId ? `/regions/children?parent_id=${provinceId}&limit=100` : null);
  const countiesLoad = useLoad(prefectureId ? `/regions/children?parent_id=${prefectureId}&limit=100` : null);

  const directChildren: Row[] = provinceChildrenLoad.data?.items ?? [];
  const prefectureList = directChildren.filter((x) => x.level === "prefecture");
  const directCountyList = directChildren.filter((x) => x.level === "county");
  const countyList: Row[] = prefectureId ? (countiesLoad.data?.items ?? []) : directCountyList;

  const [weightKg, setWeightKg] = useState("1.5");
  const [lengthCm, setLengthCm] = useState("40");
  const [widthCm, setWidthCm] = useState("30");
  const [heightCm, setHeightCm] = useState("25");
  const [volumeCbm, setVolumeCbm] = useState("");
  const [parcelCount, setParcelCount] = useState("1");
  const [pickupRequested, setPickupRequested] = useState(false);
  const [selfPickupRequested, setSelfPickupRequested] = useState(false);

  const [result, setResult] = useState<Row | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const billingMode = activeTemplate?.billing_mode ?? "actual_weight_kg";

  async function runPreview() {
    setErr(null);
    if (!activeTemplate) {
      setErr(isZh ? "暂无已发布的公开运费模板。" : "No published public shipping template available.");
      return;
    }
    try {
      const count = Math.max(1, Math.min(20, Number(parcelCount) || 1));
      const parcels = Array.from({ length: count }, (_, i) => {
        const p: Record<string, unknown> = { parcel_label: `P${i + 1}` };
        if (weightKg.trim()) p.weight_kg = weightKg.trim();
        if (lengthCm.trim() && widthCm.trim() && heightCm.trim()) {
          p.length_cm = lengthCm.trim();
          p.width_cm = widthCm.trim();
          p.height_cm = heightCm.trim();
        }
        if (volumeCbm.trim()) p.volume_cbm = volumeCbm.trim();
        return p;
      });
      const out = await request("/public/shipping-rates/calculate", "POST", {
        template_id: activeTemplate.template_id,
        template_version_id: activeTemplate.template_version_id,
        province_id: provinceId || undefined,
        prefecture_id: prefectureId || undefined,
        county_id: countyId || undefined,
        pickup_requested: activeTemplate.supports_pickup ? pickupRequested : false,
        self_pickup_requested: activeTemplate.supports_self_pickup ? selfPickupRequested : false,
        parcels,
      });
      setResult(out);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to calculate freight");
    }
  }

  return (
    <div className="stack">
      <section className="panel">
        <div className="card-head">
          <div>
            <h1>{isZh ? "国内退货与集运仓运费试算" : "China Domestic Shipping Calculator"}</h1>
            <p className="muted">
              {isZh
                ? "与正式出库报价采用同一套五模式引擎和锁定汇率；不含平台内部协议成本与毛利。"
                : "Powered by the same five-mode engine and locked CNY/USD rate used by formal dispatch quotes. Unknown dimensions or blocked regions fail closed instead of showing $0."}
            </p>
          </div>
          {tplLoad.data?.active_fx && (
            <Tag tone="blue">
              FX: 1 USD = {Number(tplLoad.data.active_fx.cny_per_usd).toFixed(4)} CNY
            </Tag>
          )}
        </div>
        {tplLoad.error && <ErrorBlock error={tplLoad.error} />}
        {err && <ErrorBlock error={err} />}

        <div className="grid two">
          <label>
            {isZh ? "计费模板 / 渠道" : "Shipping Template"}
            <select
              value={activeTemplate?.template_id ?? ""}
              onChange={(e) => {
                setSelectedTemplateId(e.target.value);
                setPickupRequested(false);
                setSelfPickupRequested(false);
                setResult(null);
              }}
            >
              {templates.map((t) => (
                <option key={t.template_id} value={t.template_id}>
                  {(isZh ? t.name_zh : t.name_en)} — {(isZh ? MODE_LABELS[t.billing_mode]?.zh : MODE_LABELS[t.billing_mode]?.en) ?? t.billing_mode}
                </option>
              ))}
            </select>
          </label>

          <label>
            {isZh ? "包裹件数" : "Parcel Count"}
            <input type="number" min={1} max={20} value={parcelCount} onChange={(e) => setParcelCount(e.target.value)} />
          </label>
        </div>

        <div className="grid three">
          <label>
            {isZh ? "省份 / 直辖市" : "Province"}
            <select
              value={provinceId}
              onChange={(e) => {
                setProvinceId(e.target.value);
                setPrefectureId("");
                setCountyId("");
              }}
            >
              <option value="">{isZh ? "请选择省份" : "Select province"}</option>
              {(provincesLoad.data?.items ?? []).map((r: Row) => (
                <option key={r.id} value={r.id}>{isZh ? r.name_zh : `${r.name_en} (${r.name_zh})`}</option>
              ))}
            </select>
          </label>

          <label>
            {isZh ? "城市 / 地级" : "City / Prefecture"}
            <select
              value={prefectureId}
              disabled={!provinceId || prefectureList.length === 0}
              onChange={(e) => {
                setPrefectureId(e.target.value);
                setCountyId("");
              }}
            >
              <option value="">
                {prefectureList.length === 0 && provinceId
                  ? (isZh ? "— 直辖市 / 省直辖 —" : "— Direct Municipality —")
                  : (isZh ? "请选择城市" : "Select city")}
              </option>
              {prefectureList.map((r: Row) => (
                <option key={r.id} value={r.id}>{isZh ? r.name_zh : `${r.name_en} (${r.name_zh})`}</option>
              ))}
            </select>
          </label>

          <label>
            {isZh ? "区 / 县" : "District / County"}
            <select
              value={countyId}
              disabled={!provinceId || (prefectureList.length > 0 && !prefectureId) || countyList.length === 0}
              onChange={(e) => setCountyId(e.target.value)}
            >
              <option value="">{isZh ? "请选择区县" : "Select district/county"}</option>
              {countyList.map((r: Row) => (
                <option key={r.id} value={r.id}>{isZh ? r.name_zh : `${r.name_en} (${r.name_zh})`}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="grid four">
          <label>
            {isZh ? "实重 (kg)" : "Weight (kg)"}
            <input value={weightKg} onChange={(e) => setWeightKg(e.target.value)} placeholder="1.5" />
          </label>
          <label>
            {isZh ? "长 (cm)" : "Length (cm)"}
            <input value={lengthCm} onChange={(e) => setLengthCm(e.target.value)} placeholder="40" />
          </label>
          <label>
            {isZh ? "宽 (cm)" : "Width (cm)"}
            <input value={widthCm} onChange={(e) => setWidthCm(e.target.value)} placeholder="30" />
          </label>
          <label>
            {isZh ? "高 (cm)" : "Height (cm)"}
            <input value={heightCm} onChange={(e) => setHeightCm(e.target.value)} placeholder="25" />
          </label>
        </div>

        {billingMode === "direct_volume_cbm" && (
          <label>
            {isZh ? "直接体积 (m³，留空按长宽高换算)" : "Direct Volume (m³, optional if L/W/H set)"}
            <input value={volumeCbm} onChange={(e) => setVolumeCbm(e.target.value)} placeholder="0.15" />
          </label>
        )}

        <div className="actions">
          {activeTemplate?.supports_pickup && (
            <label className="check">
              <input
                type="checkbox"
                checked={pickupRequested}
                onChange={(e) => {
                  setPickupRequested(e.target.checked);
                  if (e.target.checked) setSelfPickupRequested(false);
                }}
              />
              <span>{isZh ? "上门取件 (+取件费)" : "Carrier Pickup (+fee)"}</span>
            </label>
          )}
          {activeTemplate?.supports_self_pickup && (
            <label className="check">
              <input
                type="checkbox"
                checked={selfPickupRequested}
                onChange={(e) => {
                  setSelfPickupRequested(e.target.checked);
                  if (e.target.checked) setPickupRequested(false);
                }}
              />
              <span>{isZh ? "仓库自提 (-自提减免)" : "Self-Pickup (-discount)"}</span>
            </label>
          )}
          <Action run={runPreview} primary>
            {isZh ? "立即试算运费" : "Calculate Shipping Preview"}
          </Action>
        </div>
      </section>

      {result && (
        <Panel title={isZh ? "试算结果（含 CNY 与 USD 锁定汇率明细）" : "Estimated Shipping Breakdown"}>
          <div className="grid three">
            <div>
              <div className="muted">{isZh ? "应收运费 (USD)" : "Total (USD)"}</div>
              <strong>{fmtUsd(result.sell_usd_cents)}</strong>
            </div>
            <div>
              <div className="muted">{isZh ? "参考人民币 (CNY)" : "Reference (CNY)"}</div>
              <strong>{fmtCny(result.sell_cny_cents)}</strong>
            </div>
            <div>
              <div className="muted">{isZh ? "锁定汇率 / 命中层级" : "Locked FX / Matched Scope"}</div>
              <strong>
                {result.cny_per_usd} · {result.breakdown?.matched_rule?.match_scope}
              </strong>
            </div>
          </div>

          <Table
            headers={[
              isZh ? "包裹" : "Parcel",
              isZh ? "计费量" : "Chargeable Qty",
              "CNY",
              "USD",
            ]}
            rows={(result.breakdown?.parcels ?? []).map((p: Row) => [
              p.parcel_label,
              String(p.chargeable_quantity ?? "—"),
              fmtCny(p.sell_cny_cents),
              fmtUsd(p.sell_usd_cents),
            ])}
          />
        </Panel>
      )}
    </div>
  );
}
