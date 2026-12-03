"use client";

import { useState } from "react";
import { Action, ErrorBlock, Panel, request, Table, Tag, useLoad, type Row } from "./ui";

const kindLabels: Record<string, string> = {
  product_inspection: "单品/批量质检报告",
  sample_comparison: "供应商样品横向对比报告",
  golden_sample_matching: "确认样基准比对报告",
};

const renderStatusTone = (status: string): "green" | "yellow" | "red" | "outline" => {
  if (status === "rendered") return "green";
  if (status === "pending_translation" || status === "rendering") return "yellow";
  if (status === "render_failed") return "red";
  return "outline";
};

export function ReportFactsPanel({ orderId, actor }: { orderId?: string | null; actor?: Row }) {
  const { data, error, reload } = useLoad(
    orderId ? `/staff/orders/${orderId}/business-reports` : "",
  );
  const [notice, setNotice] = useState("");
  const canSupplement = Boolean(
    actor?.roles?.some((r: string) => ["support", "reviewer", "super_admin"].includes(r)),
  );
  const canRender = Boolean(
    actor?.roles?.some((r: string) => ["inspector", "reviewer", "super_admin"].includes(r)),
  );

  if (!orderId) return null;

  const reports: Row[] = data?.business_reports ?? [];

  return (
    <Panel
      title="冻结报告事实与多语言变体契约（Wave 53）"
      subtitle="同一冻结事实版本（fact_hash）由所有语言变体共享，切换或补发语言绝不篡改实测与缺陷事实。"
    >
      <div className="actions" style={{ marginBottom: 8 }}>
        <button type="button" className="button sm" onClick={reload}>
          刷新事实与变体
        </button>
      </div>
      {error && <ErrorBlock error={error} />}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {!data && !error && <p role="status">正在加载业务报告事实与语言变体…</p>}
      {data && !error && (
        <Table
          headers={["业务报告编号", "报告类型", "当前冻结事实", "语言集 / 变体状态", "操作"]}
          rows={reports.map((br: Row) => {
            const fact = br.current_fact as Row | null;
            const variants: Row[] = br.live_variants ?? [];
            const localesPresent = new Set(variants.map((v) => String(v.locale)));
            const missingLocale = !localesPresent.has("zh-CN")
              ? "zh-CN"
              : !localesPresent.has("en-US")
                ? "en-US"
                : null;
            return [
              <span key="c" className="code">
                {br.report_code}
              </span>,
              kindLabels[String(br.report_kind)] ?? br.report_kind,
              fact ? (
                <div key="f" className="cell-stack">
                  <span>v{fact.fact_version}</span>
                  <small className="code muted">{String(fact.fact_hash).slice(0, 16)}…</small>
                </div>
              ) : (
                "—"
              ),
              <div key="v" className="cell-stack" style={{ gap: 4 }}>
                {variants.map((v: Row) => (
                  <div key={v.id} className="actions" style={{ gap: 6 }}>
                    <Tag tone="outline">
                      {v.locale} · {v.artifact_kind} · r{v.generation_revision}
                    </Tag>
                    <Tag tone={renderStatusTone(String(v.render_status))}>
                      {String(v.render_status)}
                    </Tag>
                    <Tag tone={v.qa_status === "qa_approved" ? "green" : "outline"}>
                      QA: {String(v.qa_status)}
                    </Tag>
                    {canRender && v.render_status === "ready_to_render" && (
                      <Action
                        sm
                        run={async () => {
                          await request(`/staff/reports/variants/${v.id}/render-jobs`, "POST", {});
                          setNotice(`已为 ${v.locale}/${v.artifact_kind} 提交幂等渲染任务。`);
                          reload();
                        }}
                      >
                        排队渲染
                      </Action>
                    )}
                  </div>
                ))}
              </div>,
              <div key="act" className="actions">
                {canSupplement && fact && missingLocale && (
                  <Action
                    sm
                    run={async () => {
                      await request(
                        `/staff/reports/business/${br.id}/supplement-locale`,
                        "POST",
                        { locale: missingLocale },
                      );
                      setNotice(`已基于当前冻结事实 v${fact.fact_version} 补充 ${missingLocale} 语言变体。`);
                      reload();
                    }}
                  >
                    补充 {missingLocale}
                  </Action>
                )}
              </div>,
            ];
          })}
          empty="当前订单尚未生成结构化业务报告事实快照（可由检验/复核端触发冻结）。"
        />
      )}
    </Panel>
  );
}
