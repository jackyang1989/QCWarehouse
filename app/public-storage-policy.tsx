"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { localizePublicPath, type EnabledLocale } from "../packages/core/locale-contract";
import { PublicFooter, PublicHeader } from "./chrome";
import { LocaleProvider, useLocale } from "./i18n-client";
import { Panel, Table, Tag } from "./ui";

type StoragePolicyResponse = {
  is_published_policy: boolean;
  semantic_version: string;
  timezone: string;
  ordinary_free_days: number;
  bulk_free_days: number;
  waiting_default_days: number;
  statement_cycle_days: number;
  rate_schedule: Record<string, number | string>;
  golden_sample_policy_summary: { note_en: string; note_zh: string };
};

export function PublicStoragePolicyPage({
  initialLocale = "en-US",
  path = "/storage",
}: {
  initialLocale?: EnabledLocale;
  path?: string;
} = {}) {
  return (
    <LocaleProvider initialLocale={initialLocale}>
      <div className="public-frame">
        <PublicHeader path={path} locale={initialLocale} />
        <PublicStoragePolicyContent />
        <PublicFooter path={path} locale={initialLocale} />
      </div>
    </LocaleProvider>
  );
}

function PublicStoragePolicyContent() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const [policy, setPolicy] = useState<StoragePolicyResponse | null>(null);

  useEffect(() => {
    fetch("/api/v1/public/storage-policy", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) setPolicy(data);
      })
      .catch(() => undefined);
  }, []);

  const rates = policy?.rate_schedule ?? {};
  const fmt = (cents: unknown) => `$${(Number(cents ?? 0) / 100).toFixed(2)}`;

  return (
    <main id="main-content" className="shell public-shell">
      <div className="page-head">
        <p className="eyebrow">{isZh ? "公开仓储政策 · PAGE-W12" : "PUBLIC STORAGE POLICY · PAGE-W12"}</p>
        <h1>{isZh ? "普通仓储 15 天免费期与超期费率说明" : "15-Day Free Custody & Overdue Storage Policy"}</h1>
        <p className="muted">
          {isZh
            ? "免费保管期自对应实物或批次的正式 QA 报告发布且客户可访问时起算，按仓库所在时区（Asia/Shanghai）记录完整日历日；平台排队/质检/复工时间不计入客户免费期。"
            : "The 15-calendar-day free custody window starts when the QA-approved inspection report is officially published and accessible (Asia/Shanghai timezone). Receiving, inspection, QA, and platform handling delays never consume free days."}
        </p>
      </div>

      {policy && (
        <Panel
          title={isZh ? "当前生效政策与锁定期规则" : "Active Storage Policy & Lock Rules"}
          subtitle={`${policy.semantic_version} · ${policy.timezone}`}
        >
          <div className="row flexwrap" style={{ gap: 12, marginBottom: 12 }}>
            <Tag tone={policy.is_published_policy ? "green" : "yellow"}>
              {policy.is_published_policy
                ? (isZh ? "已批准正式政策" : "Published Policy")
                : (isZh ? "待批准预设基线" : "Pending Formal Approval Baseline")}
            </Tag>
            <span>{isZh ? `普通检验免费期：${policy.ordinary_free_days} 自然日` : `Ordinary Free Window: ${policy.ordinary_free_days} calendar days`}</span>
            <span>{isZh ? `大货免费期：${policy.bulk_free_days} 自然日` : `Bulk Free Window: ${policy.bulk_free_days} calendar days`}</span>
            <span>{isZh ? `等待资料/补齐期限：${policy.waiting_default_days} 自然日` : `Customer Waiting Window: ${policy.waiting_default_days} days`}</span>
          </div>
          <p className="small muted">
            {isZh ? policy.golden_sample_policy_summary.note_zh : policy.golden_sample_policy_summary.note_en}
          </p>
        </Panel>
      )}

      <Panel title={isZh ? "互斥超期日费率（单一实物同一时段仅适用一种计费单位）" : "Mutually Exclusive Overdue Storage Rates"}>
        <Table
          headers={[
            isZh ? "存储层级" : "Storage Tier",
            isZh ? "计费方式" : "Billing Unit",
            isZh ? "参考日费率" : "Daily Rate",
          ]}
          rows={[
            [isZh ? "轻薄单品" : "Light apparel / small item", isZh ? "按件/天" : "Per item / day", fmt(rates.light_item_cents ?? 15)],
            [isZh ? "普通服装" : "Standard apparel", isZh ? "按件/天" : "Per item / day", fmt(rates.standard_apparel_cents ?? 25)],
            [isZh ? "厚重外衣" : "Heavy garment", isZh ? "按件/天" : "Per item / day", fmt(rates.heavy_apparel_cents ?? 40)],
            [isZh ? "小箱（≤0.05 m³）" : "Small carton (≤0.05 m³)", isZh ? "按箱/天" : "Per carton / day", fmt(rates.carton_small_cents ?? 50)],
            [isZh ? "中箱（0.05–0.15 m³）" : "Medium carton (0.05–0.15 m³)", isZh ? "按箱/天" : "Per carton / day", fmt(rates.carton_medium_cents ?? 100)],
            [isZh ? "大箱（0.15–0.30 m³）" : "Large carton (0.15–0.30 m³)", isZh ? "按箱/天" : "Per carton / day", fmt(rates.carton_large_cents ?? 200)],
            [isZh ? "大货占用体积" : "Bulk storage volume", isZh ? "按实测 m³/天" : "Per measured m³ / day", fmt(rates.bulk_cbm_cents ?? 600)],
          ]}
        />
        <div className="actions" style={{ marginTop: 12 }}>
          <Link className="button primary" href={localizePublicPath("/pricing", locale)}>
            {isZh ? "返回定价总览" : "View Inspection Pricing"}
          </Link>
        </div>
      </Panel>
    </main>
  );
}
