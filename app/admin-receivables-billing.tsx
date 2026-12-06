"use client";

import { useState } from "react";
import { Action, Empty, ErrorBlock, Panel, Table, Tag, request, useLoad, type Row } from "./ui";

export function AdminUnifiedReceivablesPanel() {
  const obLoad = useLoad("/staff/billing/obligations");
  const recLoad = useLoad("/staff/billing/reconciliation");
  const rfLoad = useLoad("/staff/billing/refunds");
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");
  const [costChannel, setCostChannel] = useState("cainiao_manual");
  const [costRef, setCostRef] = useState("");
  const [costCents, setCostCents] = useState("1200");
  const [costNote, setCostNote] = useState("Actual domestic parcel freight voucher");
  const [staffPayUrl, setStaffPayUrl] = useState("");

  const obligations: Row[] = obLoad.data?.obligations ?? [];
  const statements: Row[] = obLoad.data?.statements ?? [];
  const byMerchant: Row[] = recLoad.data?.by_merchant ?? [];
  const agingByCur: Row[] = recLoad.data?.receivables_aging_by_currency ?? [];
  const aging = recLoad.data?.receivables_aging ?? {};
  const refunds: Row[] = rfLoad.data?.refunds ?? [];
  const disputes: Row[] = rfLoad.data?.disputes ?? [];
  const fmtCur = (cur: string | undefined, cents: unknown) => `${cur ?? "USD"} ${(Number(cents ?? 0) / 100).toFixed(2)}`;

  function reloadAll() {
    obLoad.reload();
    recLoad.reload();
    rfLoad.reload();
  }

  return (
    <div style={{ marginTop: 18 }}>
      <Panel
        title="统一应收、二次账单与多商户财务对账（TASK-229 · PAGE-M06 / PAGE-M07）"
        subtitle="按收款商户实例与币种核对毛收入、平台网关手续费、渠道实结、人工录得快递/包材成本、原商户退款、争议冻结与账龄分布。"
        badge={<button type="button" className="button sm" onClick={reloadAll}>刷新账务</button>}
      >
        {(obLoad.error || recLoad.error || rfLoad.error) && (
          <ErrorBlock error={obLoad.error ?? recLoad.error ?? rfLoad.error} />
        )}
        {err && <ErrorBlock error={err} />}
        {notice && <p role="status" className="notice">{notice}</p>}
        {staffPayUrl && (
          <p className="notice">
            已签发免登录账单链接（仅展示一次）：<code className="code">{staffPayUrl}</code>
          </p>
        )}

        {recLoad.data && (agingByCur.length > 0 ? agingByCur : [aging]).map((ag, idx) => (
          <div key={String(ag.currency ?? idx)} className="row flexwrap" style={{ gap: 12, marginBottom: 10 }}>
            <Tag tone="gray">{ag.currency ?? "USD"}</Tag>
            <Tag tone="blue">0–7天待收: {fmtCur(ag.currency, ag.bucket_0_7d_cents)}</Tag>
            <Tag tone="yellow">8–30天待收: {fmtCur(ag.currency, ag.bucket_8_30d_cents)}</Tag>
            <Tag tone="yellow">31–60天逾期: {fmtCur(ag.currency, ag.bucket_31_60d_cents)}</Tag>
            <Tag tone="red">60天+逾期: {fmtCur(ag.currency, ag.bucket_over_60d_cents)}</Tag>
            <Tag tone="green">已核准零费/豁免: {fmtCur(ag.currency, ag.total_free_authorized_cents)}</Tag>
          </div>
        ))}

        {byMerchant.length > 0 && (
          <Table
            headers={["商户实例", "币种", "毛收入", "网关手续费", "实结净额", "直采快递/包材成本", "原商户已退", "争议冻结"]}
            rows={byMerchant.map((m) => [
              <strong key="m" className="code">{m.instance_code} ({m.provider})</strong>,
              <span key="c">{m.currency}</span>,
              fmtCur(m.currency, m.total_gross_revenue_cents),
              fmtCur(m.currency, m.gateway_fee_cents),
              fmtCur(m.currency, m.settled_cash_net_cents),
              fmtCur(m.currency, m.carrier_and_direct_cost_cents),
              fmtCur(m.currency, m.secondary_refunded_cents),
              `${fmtCur(m.currency, m.dispute_cents)} (${m.open_disputes ?? 0})`,
            ])}
          />
        )}

        <div className="card" style={{ padding: 12, marginTop: 14 }}>
          <strong>补录外部实际承运商/包材成本凭证（禁止将毛收等同现金/净利润）</strong>
          <div className="row flexwrap" style={{ gap: 8, marginTop: 8 }}>
            <input value={costChannel} onChange={(e) => setCostChannel(e.target.value)} placeholder="渠道 (cainiao_manual)" />
            <input value={costRef} onChange={(e) => setCostRef(e.target.value)} placeholder="外部运单/账单号（防重）" />
            <input value={costCents} onChange={(e) => setCostCents(e.target.value)} placeholder="金额(分 cents)" />
            <input value={costNote} onChange={(e) => setCostNote(e.target.value)} placeholder="凭证说明" />
            <Action
              primary
              sm
              run={async () => {
                setErr("");
                setNotice("");
                try {
                  await request("/staff/billing/costs", "POST", {
                    cost_kind: "carrier_freight",
                    external_channel: costChannel.trim(),
                    ...(costRef.trim() ? { external_ref: costRef.trim() } : {}),
                    cost_cents: Number(costCents),
                    voucher_note: costNote.trim(),
                  });
                  setNotice("已记录实际外部成本流水。");
                  setCostRef("");
                  reloadAll();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "录入成本失败。");
                }
              }}
            >
              登记成本
            </Action>
          </div>
        </div>

        <div style={{ marginTop: 14 }}>
          <h4>统一应收义务流水 ({obligations.length})</h4>
          {obligations.length === 0 ? (
            <Empty>暂无独立应收义务记录。</Empty>
          ) : (
            <Table
              headers={["义务编号", "用途", "商户实例", "金额", "已付 / 豁免", "状态"]}
              rows={obligations.slice(0, 20).map((o) => [
                <span key="no" className="code">{o.obligation_no}</span>,
                <span key="p">{o.purpose}{o.rework_zero_fee ? " (平台返工$0)" : ""}</span>,
                <span key="m" className="code">{o.instance_code ?? "—"}</span>,
                `${o.currency} ${(Number(o.amount_cents) / 100).toFixed(2)}`,
                `付 ${(Number(o.paid_cents ?? 0) / 100).toFixed(2)} · 豁 ${(Number(o.waived_cents ?? 0) / 100).toFixed(2)}`,
                <Tag key="st" tone={o.state === "paid" ? "green" : o.state === "disputed" ? "red" : "yellow"}>{o.state}</Tag>,
              ])}
            />
          )}
        </div>

        {statements.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <h4>二次合并账单与免登录链接 ({statements.length})</h4>
            <Table
              headers={["账单号", "商户", "金额", "状态", "免登录链接操作"]}
              rows={statements.slice(0, 12).map((st) => [
                <span key="no" className="code">{st.statement_no}</span>,
                <span key="m" className="code">{st.instance_code}</span>,
                fmtCur(st.currency, st.total_cents),
                <Tag key="s" tone={st.state === "paid" ? "green" : st.state === "open" ? "yellow" : "gray"}>{st.state}</Tag>,
                st.state === "open" ? (
                  <Action
                    key="lnk"
                    sm
                    run={async () => {
                      setErr("");
                      try {
                        const res = await request(`/staff/billing/statements/${st.id}/payment-links`, "POST", { purpose: "statement_checkout" });
                        setStaffPayUrl(res.payment_url ?? "");
                        setNotice(`已为 ${st.statement_no} 生成签名免登录链接 ${res.link?.link_code ?? ""}。`);
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : "生成免登录链接失败。");
                      }
                    }}
                  >
                    生成付款链接
                  </Action>
                ) : (
                  <span key="done" className="small muted">{st.state}</span>
                ),
              ])}
            />
          </div>
        )}

        {(refunds.length > 0 || disputes.length > 0) && (
          <div style={{ marginTop: 14 }}>
            <h4>二次账单原商户退款（{refunds.length}）与争议（{disputes.length}）</h4>
            <Table
              headers={["退款/争议号", "原商户", "金额", "状态", "实物交接风险"]}
              rows={[
                ...refunds.slice(0, 10).map((r) => [
                  <span key="id" className="code">{r.id}</span>,
                  <span key="m" className="code">{r.instance_code}</span>,
                  `${r.currency} ${(Number(r.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={r.state === "succeeded" ? "green" : r.state === "rejected" ? "red" : "yellow"}>{r.state}</Tag>,
                  r.requires_manual_risk_review ? "实物已出库：人工风险复核" : "在仓",
                ]),
                ...disputes.slice(0, 10).map((d) => [
                  <span key="id" className="code">{d.provider_dispute_id}</span>,
                  <span key="m" className="code">{d.instance_code}</span>,
                  `${d.currency} ${(Number(d.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={d.state === "resolved_by_staff" ? "green" : "red"}>{d.state}</Tag>,
                  d.requires_manual_risk_review ? "实物已出库：人工风险复核" : "在仓冻结",
                ]),
              ]}
            />
          </div>
        )}
      </Panel>
    </div>
  );
}
