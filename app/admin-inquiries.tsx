"use client";

import type { SpecialInspectionCheck } from "../packages/core/special-inspection";
import Link from "next/link";
import { useState } from "react";
import type { Actor } from "../packages/core/common";
import { Empty, ErrorBlock, Panel, request, Tag, useLoad } from "./ui";

type InquiryRow = {
  id: string;
  public_no: string;
  ticket_id: string;
  ticket_public_no: string;
  inquiry_type: string;
  status: string;
  priority: string;
  source_route: string;
  locale: string;
  contact_email_masked: string;
  contact_company: string | null;
  verification_status: string;
  subject: string;
  sample_count: number;
  assignee_name: string | null;
  revision: number;
  created_at: string;
  latest_quote_id: string | null;
  latest_quote_no: string | null;
  latest_quote_status: string | null;
  latest_quote_version: number | null;
  latest_quote_currency: string | null;
  latest_quote_total_cents: number | null;
  latest_quote_valid_until: string | null;
  latest_order_public_no?: string | null;
  latest_claim_payment_status?: string | null;
};

type InquiryListResp = {
  summary: {
    total: number;
    awaiting_verification: number;
    open_queue: number;
    quote_drafting: number;
    quote_sent: number;
    declined_or_expired: number;
  };
  inquiries: InquiryRow[];
};

type QuoteRecord = {
  id: string;
  quote_no: string;
  status: string;
  current_version: number;
  currency: string;
  total_cents: number;
  subtotal_cents: number;
  discount_cents: number;
  valid_until: string | null;
  scope_summary_en: string;
  scope_summary_zh: string;
  revision: number;
  submitted_by: string | null;
  updated_by: string;
  approved_by: string | null;
  sent_at: string | null;
  declined_reason: string | null;
  withdrawn_reason: string | null;
  converted_order_id?: string | null;
  converted_order_public_no?: string | null;
  converted_order_state?: string | null;
  claim_payment_status?: string | null;
};

type InquiryDetailResp = {
  inquiry: InquiryRow & {
    contact_email?: string;
    description: string;
    internal_notes: string | null;
    closed_reason: string | null;
    service_groups_snapshot: unknown[];
    estimate_summary_snapshot: Record<string, unknown> | null;
  };
  quotes: QuoteRecord[];
  versions: Array<{
    id: string;
    quote_no: string;
    version: number;
    currency: string;
    total_cents: number;
    valid_until: string;
    snapshot_hash: string;
    sent_at: string;
  }>;
};

function fmtMoney(cents: number | null, currency: string | null) {
  if (cents === null || cents === undefined) return "—";
  const cur = currency ?? "USD";
  return `${cur === "CNY" ? "¥" : "$"}${(cents / 100).toFixed(2)} ${cur}`;
}

export function AdminInquiriesDesk({ actor }: { actor: Actor }) {
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [guestLink, setGuestLink] = useState<string | null>(null);

  // Draft builder form state
  const [lineLabelEn, setLineLabelEn] = useState("Custom Apparel Inspection Package");
  const [lineLabelZh, setLineLabelZh] = useState("定制服装实物检验服务包");
  const [lineQty, setLineQty] = useState("120");
  const [lineUnitCents, setLineUnitCents] = useState("2500");
  const [scopeEn, setScopeEn] = useState("Piece-by-piece visual workmanship and 5-point flat measurement inspection.");
  const [scopeZh, setScopeZh] = useState("逐件外观工艺核验及 5 点平铺尺寸实测。");
  const [validDays, setValidDays] = useState("7");
  const [turnaroundDays, setTurnaroundDays] = useState("4");
  const [internalCostNote, setInternalCostNote] = useState("");
  const [fulfillmentChecks,setFulfillmentChecks] = useState<SpecialInspectionCheck[]>([]);
  const updateCheck = (index:number,patch:Partial<SpecialInspectionCheck>) => {
    setFulfillmentChecks(current => current.map((check,position) => position === index ? {...check,...patch} : check));
  };

  const listQuery = new URLSearchParams();
  if (statusFilter) listQuery.set("status", statusFilter);
  if (search.trim()) listQuery.set("q", search.trim());
  const listUrl = `/staff/admin/inquiries${listQuery.size ? `?${listQuery}` : ""}`;
  const listLoad = useLoad(listUrl);
  const listData = listLoad.data as InquiryListResp | undefined;

  const detailLoad = useLoad(selectedId ? `/staff/admin/inquiries/${selectedId}` : null);
  const detail = detailLoad.data as InquiryDetailResp | undefined;

  const canApprove = actor.roles.includes("super_admin") || actor.roles.includes("reviewer");

  async function runAction(fn: () => Promise<void>) {
    setActionError(null);
    setBanner(null);
    try {
      await fn();
      listLoad.reload();
      if (selectedId) detailLoad.reload();
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }

  async function createQuoteDraft() {
    if (!selectedId) return;
    const qty = Math.max(1, Math.floor(Number(lineQty) || 1));
    const unit = Math.max(0, Math.floor(Number(lineUnitCents) || 0));
    const days = Math.max(1, Math.min(60, Math.floor(Number(validDays) || 7)));
    const validUntil = new Date(Date.now() + days * 86_400_000).toISOString();
    await runAction(async () => {
      const res = await request(
        `/staff/admin/inquiries/${selectedId}/quotes`,
        "POST",
        {
          currency: "USD",
          locale: "en-US",
          line_items: [
            {
              code: "CUSTOM_MANUAL_01",
              service_type: fulfillmentChecks.length ? "custom_manual" : "inspection",
              ...(fulfillmentChecks.length ? {fulfillment_checks:fulfillmentChecks} : {}),
              label_en: lineLabelEn.trim(),
              label_zh: lineLabelZh.trim(),
              quantity: qty,
              unit_cents: unit,
              amount_cents: qty * unit,
              is_manual_override: false,
            },
          ],
          discount_cents: 0,
          scope_summary_en: scopeEn.trim(),
          scope_summary_zh: scopeZh.trim(),
          executable_capabilities: ["visual_workmanship", "flat_measurement"],
          exclusions_en: "Excludes destructive lab testing and international freight.",
          exclusions_zh: "不含破坏性实验室测试及国际段运费。",
          turnaround_business_days: Math.max(1, Math.floor(Number(turnaroundDays) || 4)),
          terms_conditions_en: "Turnaround begins after all parcels arrive and pass intake check-in.",
          terms_conditions_zh: "交期自全部包裹到仓完成点收建档后起算。",
          internal_cost_note: internalCostNote.trim() || null,
          valid_until: validUntil,
        },
        crypto.randomUUID(),
      );
      setBanner(`已创建结构化报价草稿 ${(res as { quote?: { quote_no?: string } }).quote?.quote_no ?? ""}`);
    });
  }

  async function submitQuote(quote: QuoteRecord) {
    await runAction(async () => {
      await request(
        `/staff/admin/manual-quotes/${quote.id}/submit`,
        "POST",
        { expected_revision: quote.revision, note: "Submitted for independent approval" },
        crypto.randomUUID(),
      );
      setBanner(`报价 ${quote.quote_no} 已提交非作者审批。`);
    });
  }

  async function approveAndSend(quote: QuoteRecord) {
    await runAction(async () => {
      const res = (await request(
        `/staff/admin/manual-quotes/${quote.id}/approve-send`,
        "POST",
        { expected_revision: quote.revision, note: "Approved and issued guest quote link" },
        crypto.randomUUID(),
      )) as { guest_view_url?: string; quote?: { quote_no?: string; current_version?: number } };
      setGuestLink(res.guest_view_url ?? null);
      setBanner(`报价 ${res.quote?.quote_no ?? quote.quote_no} v${res.quote?.current_version ?? quote.current_version} 已审批发出并固化不可变版本快照。`);
    });
  }

  async function withdrawQuote(quote: QuoteRecord) {
    await runAction(async () => {
      await request(
        `/staff/admin/manual-quotes/${quote.id}/withdraw`,
        "POST",
        { expected_revision: quote.revision, reason: "Withdrawn for scope revision" },
        crypto.randomUUID(),
      );
      setBanner(`报价 ${quote.quote_no} 已撤回。`);
    });
  }

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Panel title="咨询与结构化人工报价工作台（PAGE-M49）">
        <p className="muted small">
          管理公开访客/客户结构化询价、邮箱核验状态、防重复提交、人工报价草稿、非作者 SoD + MFA 审批发出与不可变版本历史（认领转单留 TASK-202B）。
        </p>

        {listData?.summary && (
          <div className="pub-meta-grid" style={{ marginTop: 12, marginBottom: 12 }}>
            <div className="pub-meta-cell">
              <span>总咨询数</span>
              <strong>{listData.summary.total}</strong>
            </div>
            <div className="pub-meta-cell">
              <span>待邮箱验证</span>
              <strong>{listData.summary.awaiting_verification}</strong>
            </div>
            <div className="pub-meta-cell">
              <span>待跟进队列</span>
              <strong>{listData.summary.open_queue}</strong>
            </div>
            <div className="pub-meta-cell">
              <span>草稿 / 已发出</span>
              <strong>{listData.summary.quote_drafting} / {listData.summary.quote_sent}</strong>
            </div>
          </div>
        )}

        <div className="row flexwrap" style={{ gap: 8, marginBottom: 12 }}>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">全部状态</option>
            <option value="awaiting_verification">待邮箱验证</option>
            <option value="new">新咨询</option>
            <option value="assigned">已分配</option>
            <option value="clarification_needed">待澄清</option>
            <option value="quote_drafting">报价草稿中</option>
            <option value="quote_sent">报价已发出</option>
            <option value="declined">客户已拒绝</option>
            <option value="expired">已过期</option>
            <option value="closed">已关闭</option>
          </select>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索 INQ 编号、工单号、主题、脱敏邮箱…"
            style={{ minWidth: 260 }}
          />
          <button type="button" className="button sm" onClick={listLoad.reload}>刷新列表</button>
        </div>

        {banner && <div className="line-note" role="status" style={{ marginBottom: 10 }}><strong>{banner}</strong></div>}
        {guestLink && (
          <div className="line-note" style={{ marginBottom: 10 }}>
            <div><strong>访客受控只读报价链接（仅展示一次，GET 预取零副作用）：</strong></div>
            <div className="code" style={{ wordBreak: "break-all", marginTop: 4 }}>{guestLink}</div>
          </div>
        )}
        {actionError && <p className="error-text" role="alert">{actionError}</p>}
        {listLoad.error && <ErrorBlock error={listLoad.error} />}

        {listData && listData.inquiries.length === 0 ? (
          <Empty>当前筛选条件下暂无结构化咨询记录。</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>咨询编号</th>
                  <th>状态 / 验证</th>
                  <th>主题 &amp; 联系</th>
                  <th>件数</th>
                  <th>最新报价</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(listData?.inquiries ?? []).map((row) => (
                  <tr key={row.id}>
                    <td>
                      <div className="code">{row.public_no}</div>
                      <Link className="small" href={`/admin/tickets/${row.ticket_id}`}>{row.ticket_public_no}</Link>
                    </td>
                    <td>
                      <div className="row flexwrap" style={{ gap: 4 }}>
                        <Tag tone={row.status === "quote_sent" ? "green" : row.status === "declined" ? "red" : "blue"}>{row.status}</Tag>
                        <Tag tone={row.verification_status === "unverified" ? "yellow" : "outline"}>{row.verification_status}</Tag>
                      </div>
                    </td>
                    <td>
                      <div><strong>{row.subject}</strong></div>
                      <div className="small muted">{row.contact_email_masked}{row.contact_company ? ` · ${row.contact_company}` : ""}</div>
                    </td>
                    <td>{row.sample_count}</td>
                    <td>
                      {row.latest_quote_no ? (
                        <div>
                          <span className="code">{row.latest_quote_no}</span> v{row.latest_quote_version} · {row.latest_quote_status}
                          <div className="small muted">{fmtMoney(row.latest_quote_total_cents, row.latest_quote_currency)}</div>
                          {row.latest_order_public_no && (
                            <div className="small">
                              订单 <Link className="code" href={`/admin/orders/${row.latest_order_public_no}`}>{row.latest_order_public_no}</Link> · {row.latest_claim_payment_status ?? "awaiting_payment"}
                            </div>
                          )}
                        </div>
                      ) : "—"}
                    </td>
                    <td>
                      <button type="button" className="button sm" onClick={() => { setSelectedId(row.id); setGuestLink(null); }}>
                        {selectedId === row.id ? "查看中" : "打开报价"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {selectedId && detail && (
        <Panel title={`咨询详情 · ${detail.inquiry.public_no}（工单 ${detail.inquiry.ticket_public_no}）`}>
          <div className="detail-layout">
            <div style={{ display: "grid", gap: 14 }}>
              <div>
                <p><strong>主题：</strong>{detail.inquiry.subject}</p>
                <p><strong>需求描述：</strong>{detail.inquiry.description}</p>
                <p className="small muted">
                  联系邮箱：{detail.inquiry.contact_email ?? detail.inquiry.contact_email_masked} · 来源：{detail.inquiry.source_route} · 验证：{detail.inquiry.verification_status}
                </p>
              </div>

              <div>
                <h3>已建结构化人工报价（{detail.quotes.length}）</h3>
                {detail.quotes.length === 0 ? (
                  <Empty>尚未为此咨询起草结构化人工报价。</Empty>
                ) : (
                  <div style={{ display: "grid", gap: 10 }}>
                    {detail.quotes.map((q) => (
                      <div key={q.id} className="line-note" style={{ display: "grid", gap: 6 }}>
                        <div className="row flexwrap" style={{ justifyContent: "space-between", gap: 8 }}>
                          <strong>{q.quote_no} · v{q.current_version}</strong>
                          <Tag tone={q.status === "sent" ? "green" : q.status === "declined" || q.status === "withdrawn" ? "red" : "blue"}>{q.status}</Tag>
                        </div>
                        <div className="small">
                          总额：<strong>{fmtMoney(q.total_cents, q.currency)}</strong> · 有效期至：{q.valid_until ? new Date(q.valid_until).toLocaleString() : "—"}
                        </div>
                        <div className="small muted">{q.scope_summary_zh}</div>
                        {q.converted_order_public_no && (
                          <div className="small">
                            关联正式委托：<Link className="code" href={`/admin/orders/${q.converted_order_public_no}`}>{q.converted_order_public_no}</Link>（{q.converted_order_state ?? "—"} / 付款状态：{q.claim_payment_status ?? "awaiting_payment"}）
                          </div>
                        )}
                        {q.declined_reason && <div className="small">拒绝原因：{q.declined_reason}</div>}
                        {q.withdrawn_reason && <div className="small">撤回原因：{q.withdrawn_reason}</div>}
                        <div className="actions">
                          {q.status === "draft" && (
                            <button type="button" className="button sm primary" onClick={() => void submitQuote(q)}>
                              提交非作者审批
                            </button>
                          )}
                          {q.status === "in_review" && canApprove && q.submitted_by !== actor.id && q.updated_by !== actor.id && (
                            <button type="button" className="button sm primary" onClick={() => void approveAndSend(q)}>
                              审批并发送（MFA + SoD）
                            </button>
                          )}
                          {q.status === "in_review" && (q.submitted_by === actor.id || q.updated_by === actor.id) && (
                            <span className="small muted">需由另一位审批人（reviewer / super_admin）执行非作者审批发出</span>
                          )}
                          {["draft", "in_review", "sent"].includes(q.status) && (
                            <button type="button" className="button sm" onClick={() => void withdrawQuote(q)}>
                              撤回
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {detail.versions.length > 0 && (
                <div>
                  <h3>不可变已发版本快照（{detail.versions.length}）</h3>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>报价编号 / 版本</th>
                          <th>金额</th>
                          <th>有效期</th>
                          <th>快照摘要</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.versions.map((v) => (
                          <tr key={v.id}>
                            <td className="code">{v.quote_no} v{v.version}</td>
                            <td>{fmtMoney(v.total_cents, v.currency)}</td>
                            <td>{new Date(v.valid_until).toLocaleString()}</td>
                            <td className="code">{v.snapshot_hash.slice(0, 14)}…</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <aside>
              <h3>起草新结构化报价草稿</h3>
              <div style={{ display: "grid", gap: 10 }}>
                <label>
                  英文服务行描述
                  <input value={lineLabelEn} onChange={(e) => setLineLabelEn(e.target.value)} />
                </label>
                <label>
                  中文服务行描述
                  <input value={lineLabelZh} onChange={(e) => setLineLabelZh(e.target.value)} />
                </label>
                <div className="fields">
                  <label>
                    件数
                    <input type="number" min={1} value={lineQty} onChange={(e) => setLineQty(e.target.value)} />
                  </label>
                  <label>
                    单价（美分 cents）
                    <input type="number" min={0} value={lineUnitCents} onChange={(e) => setLineUnitCents(e.target.value)} />
                  </label>
                </div>
                <div className="fields">
                  <label>
                    有效天数
                    <input type="number" min={1} max={60} value={validDays} onChange={(e) => setValidDays(e.target.value)} />
                  </label>
                  <label>
                    预计工作日
                    <input type="number" min={1} max={120} value={turnaroundDays} onChange={(e) => setTurnaroundDays(e.target.value)} />
                  </label>
                </div>
                <label>
                  英文范围说明
                  <textarea value={scopeEn} onChange={(e) => setScopeEn(e.target.value)} />
                </label>
                <label>
                  中文范围说明
                  <textarea value={scopeZh} onChange={(e) => setScopeZh(e.target.value)} />
                </label>
                <label>
                  内部成本备注（绝不向访客或客户暴露）
                  <input value={internalCostNote} onChange={(e) => setInternalCostNote(e.target.value)} placeholder="仅供内部核价备忘" />
                </label>
                <fieldset className="field stack-xs">
                  <legend>逐件专项检查清单</legend>
                  {fulfillmentChecks.map((check,index) => <div className="form card flat" key={index}>
                    <div className="fields">
                      <label>中文项目名<input maxLength={120} value={check.label_zh}
                        onChange={event => updateCheck(index,{label_zh:event.target.value})} /></label>
                      <label>英文项目名<input maxLength={120} value={check.label_en}
                        onChange={event => updateCheck(index,{label_en:event.target.value})} /></label>
                    </div>
                    <label>中文检查方法<textarea maxLength={200} value={check.method_zh}
                      onChange={event => updateCheck(index,{method_zh:event.target.value})} /></label>
                    <label>英文检查方法<textarea maxLength={200} value={check.method_en}
                      onChange={event => updateCheck(index,{method_en:event.target.value})} /></label>
                    <div className="fields">
                      <label>结果类型<select value={check.result_type} onChange={event => updateCheck(index,
                        event.target.value === "measurement" ? {result_type:"measurement",unit:"cm"} : {result_type:"observation",unit:undefined})}>
                        <option value="observation">文字观察</option>
                        <option value="measurement">实测数值</option>
                      </select></label>
                      {check.result_type === "measurement" && <label>实测单位<select value={check.unit}
                        onChange={event => updateCheck(index,{unit:event.target.value as SpecialInspectionCheck["unit"]})}>
                        {["mm","cm","g","kg","count"].map(unit => <option key={unit} value={unit}>{unit === "count" ? "个" : unit}</option>)}
                      </select></label>}
                    </div>
                    <label className="check"><input type="checkbox" checked={check.requires_photo}
                      onChange={event => updateCheck(index,{requires_photo:event.target.checked})} /> 必须拍摄原件照片</label>
                    <button type="button" className="button sm" onClick={() => setFulfillmentChecks(current =>
                      current.filter((_,position) => position !== index))}>删除本项</button>
                  </div>)}
                  <button type="button" className="button sm" disabled={fulfillmentChecks.length >= 20} onClick={() =>
                    setFulfillmentChecks(current => [...current,{
                      label_zh:"",label_en:"",method_zh:"",method_en:"",result_type:"observation",requires_photo:true,
                    }])}>添加专项检查</button>
                </fieldset>
                <button type="button" className="button primary sm" onClick={() => void createQuoteDraft()}>
                  保存报价草稿
                </button>
              </div>
            </aside>
          </div>
        </Panel>
      )}
    </div>
  );
}
