"use client";

import Link from "next/link";
import { useState } from "react";
import {
  Action,
  Empty,
  ErrorBlock,
  Field,
  FileInput,
  Form,
  MediaButton,
  Panel,
  RequestError,
  Select,
  Tag,
  request,
  text,
  useLoad,
  useWorkspaceStamp,
  type Row,
} from "./ui";

export type Language = (cn: string, en: string) => string;
type Context = { l: Language; data: Row; actor: Row; refresh: () => void };
type Pair = [string, string, string];
export const options = (l: Language, items: Pair[]) => items.map(([id, cn, en]) => ({ id, label: l(cn, en) }));
export const titles = (l: Language, items: Pair[], value: string) =>
  options(l, items).find((x) => x.id === value)?.label ?? value;
export const priorities: Pair[] = [
  ["normal", "常规", "Normal"],
  ["high", "高优", "High"],
  ["urgent", "紧急", "Urgent"],
  ["low", "低", "Low"],
];
export const teams: Pair[] = [
  ["customer_support", "客服", "Support"],
  ["warehouse_ops", "仓库运营", "Warehouse"],
  ["qc_qa", "质检复核", "Quality"],
  ["logistics_billing", "物流与账务", "Logistics & billing"],
  ["finance", "财务", "Finance"],
  ["super_admin", "主管", "Supervisor"],
];
const languages: Pair[] = [
  ["zh-CN", "简体中文", "Simplified Chinese"],
  ["en-US", "英语", "English"],
];
const staff = "/staff/support/tickets/";
export const money = (n: number, c: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: c, currencyDisplay: "code" }).format(n / 100);
export const date = (f: FormData, k: string) => (text(f, k) ? new Date(text(f, k)).toISOString() : undefined);
export const categoryOptions = (l: Language, items: Row[]) =>
  items.filter((c) => c.enabled).map((c) => ({ id: c.code, label: l(c.name_zh, c.name_en) }));
const fill = (body: string, d: Row) =>
  body.replaceAll("{case_no}", d.public_no).replaceAll("{order_no}", d.order_number || "");

function detectLocalHighRiskLabels(bodyText: string, category: string, l: Language): string[] {
  const tags: string[] = [];
  const lower = bodyText.toLowerCase();
  if (
    category === "payment_refund" ||
    /(\$|usd|cny|rmb|refund|compensat|quote|fee|charge|waive|credit|price|payment|退款|赔偿|赔付|费用|报价|账单|金额|退回|免除|美元|人民币)/i.test(
      lower,
    )
  ) {
    tags.push(l("涉及金额 / 报价 / 退款", "Financial amount or refund"));
  }
  if (
    category === "measurement_dispute" ||
    /(cm|mm|inch|tolerance|measur|spec|scope|retest|re-?inspect|verdict|pass|fail|dimension|公差|实测|尺寸|测量|复测|复检|标准|范围|结论|合格|不合格)/i.test(
      lower,
    )
  ) {
    tags.push(l("涉及尺寸 / 公差 / 质检结论", "Measurement, spec, or verdict"));
  }
  if (
    category === "damage_or_loss" ||
    /(authoriz|confirm|liability|legal|waiver|contract|dispos|retire|scrap|授权|确认|责任|合同|销毁|处分|免责)/i.test(
      lower,
    )
  ) {
    tags.push(l("涉及授权 / 责任认定", "Authorization or liability"));
  }
  return tags;
}

export function NewCase({
  l,
  config,
  refresh,
  expanded = true,
  onOpenTicket,
}: {
  l: Language;
  config: Row;
  refresh: () => void;
  expanded?: boolean;
  onOpenTicket?: (ticketId: string) => void;
}) {
  const [search, find] = useState("");
  const [customer, select] = useState<Row>();
  const [guest, setGuest] = useState(false);
  const [channel, source] = useState("staff_proactive");
  const [created, done] = useState<Row>();
  const [dispatch, send] = useState(false);
  const [body, type] = useState("");
  const [confirm, approve] = useState(false);
  const customers = useLoad(
    !guest && search ? "/staff/admin/customers?status=all&limit=30&page=1&q=" + encodeURIComponent(search) : null,
  );
  const account = useLoad(!guest && customer ? "/staff/admin/customers/" + customer.id : null);
  const modes: Pair[] = [
    ["staff_proactive", "客服主动跟进", "Proactive support"],
    ["email_manual", "邮件人工登记", "Email log"],
    ["whatsapp_manual", "WhatsApp 人工登记", "WhatsApp log"],
    ["public_inquiry", "官网询价转工单", "Website inquiry"],
  ];
  const manual = ["email_manual", "whatsapp_manual"].includes(channel);
  const reset = () => {
    approve(false);
    send(false);
    type("");
  };

  if (created) {
    return (
      <Panel title={l("工单创建成功", "Case Created")}>
        <div className="notice" role="status">
          <strong>{created.public_no}</strong> ·{" "}
          {created.visibility === "public"
            ? l("首条公开回复已记录并触发通知。", "Public first reply recorded.")
            : l("首条内部备注已记录。", "Initial note recorded as internal.")}
        </div>
        <div className="actions" style={{ marginTop: 12 }}>
          {onOpenTicket ? (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                onOpenTicket(String(created.id));
                done(undefined);
              }}
            >
              {l("在三栏工作台接手处理", "Open in 3-Column Workbench")}
            </button>
          ) : (
            <Link className="button primary" href={"/admin/tickets/" + created.id}>
              {l("接手工单", "Open case")} · {created.public_no}
            </Link>
          )}
          <button
            type="button"
            className="button"
            onClick={() => {
              reset();
              find("");
              select(undefined);
              done(undefined);
            }}
          >
            {l("继续新建下一单", "Create another case")}
          </button>
        </div>
      </Panel>
    );
  }

  const content = (
    <>
      <p className="muted">
        {l(
          "外部邮件/WhatsApp 沟通只做合规内部留痕登记，不从本表单直接对外发送；如需对外发信，请在工单三栏工作台通过经核校的公开回复提交。",
          "External email/WhatsApp entries are logged for audit only and never send outbound messages directly from this form.",
        )}
      </p>
      <div className="actions" style={{ marginBottom: 12 }}>
        {[false, true].map((value) => (
          <button
            type="button"
            key={String(value)}
            className={"button sm" + (value === guest ? " primary" : "")}
            onClick={() => {
              reset();
              select(undefined);
              setGuest(value);
            }}
          >
            {value ? l("未绑定访客 / 外部咨询", "Unregistered guest") : l("已注册客户档案", "Registered customer")}
          </button>
        ))}
      </div>
      {!guest && (
        <>
          <Form
            inline
            label={l("查找客户", "Find customer")}
            run={async (f) => {
              select(undefined);
              reset();
              find(text(f, "lookup"));
              customers.reload();
            }}
          >
            <Field name="lookup" label={l("专属收件码、订单号、客户名称或邮箱", "Receiving code, order, name or email")} />
          </Form>
          {(customers.error || account.error) && <ErrorBlock error={customers.error || account.error} />}
          {customers.data && (
            <div className="form" style={{ marginTop: 10 }}>
              <label>
                {l("选择已核实归属的客户账户", "Select verified customer")}
                <select
                  value={customer?.id || ""}
                  onChange={(e) => {
                    reset();
                    select(customers.data!.rows.find((r: Row) => r.id === e.target.value));
                  }}
                >
                  <option value="">{customers.data.rows.length ? l("请选择客户", "Choose customer") : l("没有匹配客户", "No matches")}</option>
                  {customers.data.rows.map((r: Row) => (
                    <option key={r.id} value={r.id}>
                      {[r.receiving_code, r.display_name, r.email].filter(Boolean).join(" · ")}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </>
      )}
      {(guest || (customer && account.data && !account.error)) && (
        <Form
          key={customer?.id || "guest"}
          label={l("创建服务工单", "Create support case")}
          idempotent
          submitDisabled={dispatch && !confirm}
          run={async (f, key) => {
            const result = await request(
              "/staff/support/tickets",
              "POST",
              {
                customer_user_id: customer?.id,
                contact_email: guest ? text(f, "email") : undefined,
                order_id: text(f, "order") || undefined,
                source_channel: channel,
                taxonomy_code: text(f, "taxonomy_code"),
                priority: text(f, "priority"),
                actual_communicated_at: manual ? date(f, "when") : undefined,
                actual_communicated_at_unknown: manual && !text(f, "when"),
                external_reference: text(f, "external") || undefined,
                subject: text(f, "subject"),
                body,
                send_initial_public_reply: dispatch && !guest && !manual,
                confirm_high_risk: dispatch && confirm,
              },
              key,
            );
            done(result);
            refresh();
          }}
        >
          {guest ? (
            <Field name="email" type="email" label={l("访客联系邮箱", "Guest contact email")} />
          ) : (
            <Select
              name="order"
              label={l("关联订单（选填）", "Related order (optional)")}
              required={false}
              choices={account.data!.orders.map((r: Row) => ({ id: r.id, label: r.public_no + " · " + (r.service_title || r.state) }))}
            />
          )}
          <div className="grid three">
            <label>
              {l("来源渠道", "Source")}
              <select
                name="source"
                value={channel}
                onChange={(e) => {
                  source(e.target.value);
                  send(false);
                  approve(false);
                }}
              >
                {options(l, modes).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <Select name="taxonomy_code" label={l("工单分类", "Category")} choices={categoryOptions(l, config.categories)} />
            <Select name="priority" label={l("优先级", "Priority")} value="normal" choices={options(l, priorities)} />
          </div>
          {manual && (
            <div className="grid two">
              <Field
                name="when"
                type="datetime-local"
                required={false}
                label={l("实际沟通时间（本机时区，留空标记未知）", "When communicated (blank if unknown)")}
              />
              <Field name="external" required={false} label={l("外部消息参考号 / 邮件主题 ID", "External reference")} />
            </div>
          )}
          <Field name="subject" label={l("工单主题（客户中心可见）", "Subject (customer visible)")} />
          {!guest && !manual && (
            <label className="check">
              <input
                type="checkbox"
                name="dispatch"
                checked={dispatch}
                onChange={(e) => {
                  send(e.target.checked);
                  approve(false);
                  type("");
                }}
              />
              {l("同时向客户发出首条公开回复（切换会清空下方正文）", "Post a public first reply (switching clears text)")}
            </label>
          )}
          <label>
            {dispatch ? l("向客户公开发送内容", "Public reply body") : l("内部留痕记录（不向客户发送）", "Internal note, not sent")}
            <textarea
              name="body"
              minLength={2}
              maxLength={2000}
              value={body}
              onChange={(e) => {
                type(e.target.value);
                approve(false);
              }}
              required
            />
          </label>
          {dispatch && (
            <>
              <div className="notice">
                <strong>{customer?.receiving_code}</strong> · {body}
              </div>
              <label className="check">
                <input type="checkbox" name="approval" checked={confirm} required onChange={(e) => approve(e.target.checked)} />
                {l("已核对收件客户、公开正文及金额、规格与履约承诺", "I verified the recipient, final message, amounts, specifications and commitments.")}
              </label>
            </>
          )}
        </Form>
      )}
    </>
  );

  if (!expanded) {
    return (
      <details>
        <summary>{l("主动建单或登记已有沟通", "Create a case or log a conversation")}</summary>
        {content}
      </details>
    );
  }

  return (
    <Panel
      title={l("主动创建服务工单 / 登记外部沟通", "Proactive Case Creation & External Correspondence Log")}
      subtitle={l("支持检索注册客户关联订单、登记访客邮件或 WhatsApp 来往摘要。", "Look up verified customer accounts, link orders, or log guest/external correspondence.")}
    >
      {content}
    </Panel>
  );
}

export function EventHistory({ l, data, refresh }: Context) {
  const stamp = useWorkspaceStamp();
  const states: Pair[] = [
    ["manual_only", "需人工翻译", "Manual translation needed"],
    ["machine_ready", "AI 待复核", "Awaiting review"],
    ["pending", "AI 排队中", "Queued"],
    ["human_confirmed", "人工已核实", "Verified"],
    ["failed", "翻译失败", "Failed"],
  ];
  return (
    <Panel title={l("异步会话时间线与双语翻译对照", "Conversation Timeline & Translation Review")}>
      {data.events.length === 0 ? (
        <Empty>{l("暂无消息记录。", "No conversation entries yet.")}</Empty>
      ) : (
        <ol className="support-chat-list">
          {data.events.map((e: Row) => {
            const isStatusChange = e.kind === "state_change";
            const internal = e.visibility !== "public" || e.kind !== "message";
            const isCustomer = !internal && e.actor_type === "customer";
            const target = e.original_locale === "en-US" ? "zh-CN" : "en-US";
            const bubbleClass = isStatusChange
              ? "chat-bubble chat-bubble-system"
              : internal
                ? "chat-bubble chat-bubble-internal"
                : isCustomer
                  ? "chat-bubble chat-bubble-customer"
                  : "chat-bubble chat-bubble-staff";

            return (
              <li key={e.id} className={bubbleClass}>
                <div className="chat-bubble-head">
                  <div className="actions" style={{ gap: 6 }}>
                    {isStatusChange ? (
                      <Tag tone="gray">{l("状态变更", "Status change")}</Tag>
                    ) : internal ? (
                      <Tag tone="yellow">{l("内部备注 · 客户不可见", "Internal · Private")}</Tag>
                    ) : isCustomer ? (
                      <Tag tone="blue">{l("客户来信", "Customer")}</Tag>
                    ) : e.id === data.review_result_event_id ? (
                      <Tag tone="green">{l("本轮公开处理结论", "Public review result")}</Tag>
                    ) : (
                      <Tag tone="blue">{l("客服公开回复", "Public reply")}</Tag>
                    )}
                    <strong>{e.actor_name || ""}</strong>
                    {e.original_locale && !isStatusChange && (
                      <small className="muted">{e.original_locale === "zh-CN" ? l("中文原文", "Chinese") : l("英文原文", "English")}</small>
                    )}
                  </div>
                  <small className="muted">{stamp(e.created_at)}</small>
                </div>

                <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{e.body}</p>

                {e.external_reference && (
                  <small className="muted" style={{ display: "block", marginTop: 4 }}>
                    {e.external_reference} · {e.actual_communicated_at_unknown ? l("沟通时间未知", "Time unknown") : stamp(e.actual_communicated_at)}
                  </small>
                )}

                {e.media_ids?.length > 0 && (
                  <div className="actions" style={{ marginTop: 6 }}>
                    <MediaButton ids={e.media_ids} label={l("查看附件", "View attachments") + " (" + e.media_ids.length + ")"} />
                  </div>
                )}

                {!internal &&
                  e.translations?.map((t: Row) => (
                    <div
                      key={t.id}
                      style={{
                        marginTop: 8,
                        padding: "8px 10px",
                        borderRadius: 7,
                        background: "rgba(255,255,255,0.75)",
                        border: "1px solid #d9e3f0",
                      }}
                    >
                      {t.direction === "outbound_staff" && t.source_text_snapshot !== e.body && (
                        <p style={{ margin: "0 0 4px", fontSize: 12.5 }}>
                          <strong>{l("员工中文原文：", "Staff original: ")}</strong>
                          {t.source_text_snapshot}
                        </p>
                      )}
                      <div className="actions" style={{ gap: 6, marginBottom: !t.frozen_at ? 4 : 0 }}>
                        <Tag tone={t.translation_status === "human_confirmed" ? "green" : t.translation_status === "failed" ? "red" : "blue"}>
                          {t.target_locale} · {titles(l, states, t.translation_status)}
                        </Tag>
                        {t.frozen_at && <small className="muted">{l("发送快照已锁定", "Delivery snapshot locked")}</small>}
                      </div>
                      {!t.frozen_at && (t.effective_translation || t.machine_translation) && (
                        <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{t.effective_translation || t.machine_translation}</p>
                      )}
                    </div>
                  ))}

                {isCustomer && (
                  <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px dashed #e1e8f2" }}>
                    <div className="actions" style={{ gap: 8 }}>
                      <Action
                        sm
                        idempotent
                        run={async (key) => {
                          await request(staff + data.id + "/events/" + e.id + "/translate", "POST", { target_locale: target }, key);
                          refresh();
                        }}
                      >
                        {target === "zh-CN" ? l("AI 翻译为中文", "AI Translate to Chinese") : l("AI 翻译为英文", "AI Translate to English")}
                      </Action>
                      <details style={{ margin: 0 }}>
                        <summary style={{ fontSize: 12, cursor: "pointer" }}>{l("人工修订译文", "Edit manual translation")}</summary>
                        <Form
                          label={l("确认人工译文", "Confirm translation")}
                          idempotent
                          run={async (f, key) => {
                            await request(
                              staff + data.id + "/events/" + e.id + "/translate",
                              "POST",
                              {
                                target_locale: target,
                                trigger_ai: false,
                                human_revised_translation: text(f, "manual"),
                                confirm_translation: true,
                              },
                              key,
                            );
                            refresh();
                          }}
                        >
                          <label>
                            {target === "zh-CN" ? l("中文对照译文", "Chinese translation") : l("英文对照译文", "English translation")}
                            <textarea name="manual" maxLength={4000} required />
                          </label>
                        </Form>
                      </details>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}

export function Composer({ l, data, refresh }: Context) {
  const draft = data.draft;
  const localOnly = !data.org_id || data.inquiry?.portal_reply === false;
  const [internal, selectMode] = useState(localOnly || draft?.mode === "internal_note");
  const [note, writeNote] = useState(draft?.mode === "internal_note" ? draft.body : "");
  const pub = draft?.mode === "public_reply" ? draft : null;
  const [source, write] = useState<string>(pub?.body || "");
  const [translation, translate] = useState<string>(pub?.translated_preview || "");
  const [target, changeTarget] = useState<string>(pub?.target_locale || (data.original_locale === "zh-CN" ? "zh-CN" : "en-US"));
  const [template, choose] = useState<Row>();
  const [confirmedRevision, approve] = useState<string | null>(null);
  const [revision, clearFiles] = useState(0);
  const [resultRevision, selectResult] = useState<number | null>(null);
  const markResult = (value: boolean) => selectResult(value ? data.revision : null);
  const reviewResult = resultRevision === data.revision && !data.review_result_pending;
  const confirmationKey = String(data.revision) + ":" + Boolean(data.review_result_pending);
  const confirmed = confirmedRevision === confirmationKey;
  const confirm = (value: boolean) => approve(value ? confirmationKey : null);
  const [notice, notify] = useState("");
  const [aiStatusNotice, setAiStatusNotice] = useState("");
  const [aiTranslating, setAiTranslating] = useState(false);
  const [attachments, setFiles] = useState<string[]>([]);

  const sourceLanguage = /[\u4e00-\u9fff]/.test(source) ? "zh-CN" : "en-US";
  const cross = sourceLanguage !== target;
  const outgoing = (cross ? translation : source).trim();
  const mode = internal ? "internal_note" : "public_reply";
  const riskTags = !internal ? detectLocalHighRiskLabels(`${source}\n${translation}`, String(data.category ?? ""), l) : [];

  const clear = () => {
    confirm(false);
    markResult(false);
    setFiles([]);
    clearFiles((n) => n + 1);
  };
  const switchTo = (toNote: boolean) => {
    if (toNote !== internal) {
      selectMode(toNote);
      clear();
      notify("");
      setAiStatusNotice("");
    }
  };

  async function runDraftTranslation() {
    if (source.trim().length < 2 || aiTranslating) return;
    setAiTranslating(true);
    setAiStatusNotice("");
    try {
      const res = await request(staff + data.id + "/translate-draft", "POST", {
        source_body: source.trim(),
        target_locale: target,
      });
      if (res.translated_text && typeof res.translated_text === "string") {
        translate(res.translated_text);
        confirm(false);
      }
      setAiStatusNotice(l(String(res.provider_notice_zh ?? ""), String(res.provider_notice_en ?? "")));
    } catch (err) {
      setAiStatusNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setAiTranslating(false);
    }
  }

  return (
    <Panel title={internal ? l("内部备注（仅员工可见）", "Internal Note (Staff Only)") : l("双语回复工作区", "Bilingual Reply Composer")}>
      <div className="actions" style={{ marginBottom: 8 }}>
        {!localOnly && (
          <button type="button" className={"button sm" + (!internal ? " primary" : "")} onClick={() => switchTo(false)}>
            {l("公开回复客户", "Public Reply")}
          </button>
        )}
        <button type="button" className={"button sm" + (internal ? " primary" : "")} onClick={() => switchTo(true)}>
          {l("内部备注（不外发）", "Internal Note")}
        </button>
        <Action
          sm
          run={async () => {
            const saved = await request(
              staff + data.id + "/draft",
              "PUT",
              internal ? { mode, body: note } : { mode, body: source, target_locale: target, translated_preview: cross ? translation : null },
            );
            if (saved.mode !== mode) throw new Error(l("未能核实草稿。", "Draft not verified."));
            notify(internal ? l("已保存内部备注草稿。", "Private draft saved.") : l("已保存公开回复草稿。", "Reply draft saved."));
            refresh();
          }}
        >
          {l("保存草稿", "Save Draft")}
        </Action>
      </div>
      <p className="muted" style={{ fontSize: 12 }}>
        {l(
          "系统在切换回复/备注模式时会保护草稿隔离；附件不会暂存或随模式切换。高风险承诺须人工预览确认。",
          "Drafts are isolated between public reply and internal note modes. High-risk messages require human review.",
        )}
      </p>
      {localOnly && (
        <p className="notice">
          {l("当前为访客咨询且无客户门户账户，仅支持记录内部备注或外部沟通日志。", "Guests have no portal account. Log internal correspondence only.")}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {aiStatusNotice && (
        <p role="status" className="notice">
          {aiStatusNotice}
        </p>
      )}
      <Form
        key={mode + revision}
        idempotent
        label={
          internal
            ? l("保存内部备注", "Record Internal Note")
            : reviewResult
              ? l("发送本轮公开处理结论", "Send Public Review Result")
              : l("确认并发出公开回复", "Send Reviewed Public Reply")
        }
        submitDisabled={internal ? note.trim().length < 2 : !confirmed || outgoing.length < 2 || source.trim().length < 2 || /\{[\w_]+\}/.test(outgoing)}
        run={async (f, key) => {
          const files = f.getAll("photo").filter((x): x is File => x instanceof File && x.size > 0);
          if (files.length > 4 || files.some((file) => file.size > 8000000) || files.reduce((total, file) => total + file.size, 0) > 24900000) {
            throw new Error(l("最多 4 张照片，单张不超过 8 MB，合计不超过 24.9 MB。", "Attach up to 4 photos, 8 MB each and 24.9 MB combined."));
          }
          const payload: Row = internal
            ? { kind: "internal_note", revision: data.revision, body: note }
            : {
                revision: data.revision,
                source_body: source,
                target_locale: target,
                translated_body: cross ? translation : undefined,
                confirm_high_risk: confirmed,
                reply_by: date(f, "deadline"),
                ...(reviewResult ? { review_result: true } : {}),
                quick_reply_code: template?.code,
                quick_reply_version: template?.version,
              };
          if (files.length) {
            const form = new FormData();
            for (const [name, value] of Object.entries(payload)) if (value !== undefined) form.set(name, String(value));
            files.forEach((file) => form.append("photo", file));
            await request(staff + data.id + (internal ? "/internal-note" : "/reply-translated"), "POST", form, key);
          } else {
            await request(internal ? "/staff/tickets/" + data.id + "/events" : staff + data.id + "/reply-translated", "POST", payload, key);
          }
          if (internal) writeNote("");
          else {
            write("");
            translate("");
            choose(undefined);
          }
          clear();
          setAiStatusNotice("");
          notify(internal ? l("内部备注已保存，仅员工可见。", "Private note recorded.") : l("已发出经核对的公开回复。", "Reviewed public reply sent."));
          refresh();
        }}
      >
        {internal ? (
          <label>
            {l("内部备注正文（绝对不会发送给客户或送往第三方翻译）", "Staff only. Never sent or translated.")}
            <textarea
              required
              name="note"
              maxLength={2000}
              minLength={2}
              value={note}
              onChange={(e) => {
                writeNote(e.target.value);
                notify("");
              }}
            />
          </label>
        ) : (
          <>
            <div className="grid two">
              <label>
                {l("客户目标语言", "Customer target language")}
                <select
                  name="target"
                  value={target}
                  onChange={(e) => {
                    changeTarget(e.target.value);
                    confirm(false);
                    translate("");
                    choose(undefined);
                    notify("");
                    setAiStatusNotice("");
                  }}
                >
                  {options(l, languages).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {l("快捷回复模板", "Quick reply template")}
                <select
                  name="template"
                  value={template?.code || ""}
                  onChange={(e) => {
                    const selected = data.quick_replies.find((r: Row) => r.code === e.target.value);
                    choose(selected);
                    confirm(false);
                    notify("");
                    setAiStatusNotice("");
                    if (selected) {
                      write(fill(selected.body_zh, data));
                      translate(fill(selected.body_en, data));
                    }
                  }}
                >
                  <option value="">{l("手工撰写回复", "Write manually")}</option>
                  {data.quick_replies.map((r: Row) => (
                    <option key={r.id} value={r.code}>
                      {l(r.title_zh, r.title_en)} · v{r.version}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              {l("客服输入正文（支持中文撰写或直接使用目标语言）", "Staff message (Chinese or target language)")}
              <textarea
                name="source"
                minLength={2}
                maxLength={2000}
                value={source}
                required
                onChange={(e) => {
                  write(e.target.value);
                  confirm(false);
                  translate("");
                  notify("");
                  setAiStatusNotice("");
                }}
              />
            </label>
            {cross && (
              <div>
                <div className="actions" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                  <label htmlFor={`support-draft-tr-${data.id}`} style={{ fontWeight: 700, margin: 0 }}>
                    {l("拟发送给客户的最终译文", "Final translated text for customer")} ({target})
                  </label>
                  <button
                    type="button"
                    className="button sm"
                    disabled={source.trim().length < 2 || aiTranslating}
                    onClick={() => void runDraftTranslation()}
                  >
                    {aiTranslating ? l("正在调用 AI 翻译…", "Translating…") : l("AI 一键生成译文", "AI Translate Draft")}
                  </button>
                </div>
                <textarea
                  id={`support-draft-tr-${data.id}`}
                  name="translation"
                  minLength={2}
                  maxLength={2000}
                  value={translation}
                  required
                  placeholder={l("点击右上角「AI 一键生成译文」，或由客服直接录入/修订目标语言译文", "Click AI Translate Draft or enter reviewed translation")}
                  onChange={(e) => {
                    translate(e.target.value);
                    confirm(false);
                    notify("");
                  }}
                />
              </div>
            )}
            {riskTags.length > 0 && (
              <div className="notice warning" role="alert">
                <strong>{l("高风险内容复核提醒：", "High-risk review required: ")}</strong>
                {riskTags.join(" · ")}
                <div style={{ fontSize: 12, marginTop: 3 }}>
                  {l(
                    "涉及价格、退款、规格公差或责任授权时，禁止由机器译文自动发信或改变任务范围，必须逐句核实后确认发送。",
                    "Amounts, refunds, tolerances, and authorizations require explicit human confirmation before sending.",
                  )}
                </div>
              </div>
            )}
            {data.review_result_pending ? (
              <p className="notice" role="status">
                {l(
                  "复检尚无正式处理结果。可发送进度更新或追问，暂不能勾选为本轮处理结论。",
                  "The reinspection decision is pending. You can send an update or question, not a final result.",
                )}
              </p>
            ) : (
              data.review_result_required && (
                <label className="check">
                  <input
                    type="checkbox"
                    name="review_result"
                    checked={reviewResult}
                    onChange={(e) => {
                      markResult(e.target.checked);
                      confirm(false);
                    }}
                  />
                  {l(
                    "作为本轮公开处理结论发送（须写明核实依据、结论及受限条件；普通沟通请勿勾选）",
                    "Send as this round's review result (include evidence, outcome, and any limits).",
                  )}
                </label>
              )
            )}
            {!reviewResult && (
              <label>
                {l("期望客户回复截止时间（本机时区，选填）", "Customer reply deadline (local time, optional)")}
                <input type="datetime-local" name="deadline" onChange={() => confirm(false)} />
              </label>
            )}
          </>
        )}
        <label>
          {internal ? l("内部附件（仅员工可见）", "Private photos") : l("公开附件（随回复发送客户）", "Public photos")}
          <span
            onChange={(e) => {
              const input = e.target as HTMLInputElement;
              setFiles(Array.from(input.files || []).map((f) => f.name));
              confirm(false);
            }}
          >
            <FileInput multiple />
          </span>
        </label>
        {!internal && (
          <>
            <div className="notice">
              <strong>
                {reviewResult && l("本轮处理结论 · ", "Review result · ")}
                {l("发送预览 -> ", "Delivery preview -> ")}
                {data.customer?.receiving_code || data.public_no} · {target}
              </strong>
              <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", marginTop: 4 }}>{outgoing || "—"}</p>
              {attachments.length > 0 && <p>{attachments.join(" · ")}</p>}
            </div>
            {template?.high_risk && (
              <p className="notice warning">{l("该快捷回复已标记高风险，请逐项复核金额与变量。", "High-risk template. Review every claim.")}</p>
            )}
            <label className="check">
              <input name="review" required type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
              {l(
                "我已核对收件客户、最终发送语言正文、附件内容及所有金额、规格和履约承诺",
                "I verified the recipient, final text, attachments, amounts, measurement conclusions and commitments.",
              )}
            </label>
          </>
        )}
      </Form>
    </Panel>
  );
}

const kinds: Pair[] = [
  ["warehouse_verification", "仓库实物核验", "Warehouse verification"],
  ["reinspection_retest", "实物复测", "Physical retest"],
  ["report_correction", "报告更正", "Report correction"],
  ["scope_supplement_quote", "追加服务报价", "Supplemental quote"],
  ["refund_request", "申请二次款退款", "Secondary refund request"],
  ["finance_check", "财务核实", "Finance check"],
  ["outbound_limitation_review", "已出库限制", "Outbound limitation"],
  ["general_internal", "内部协同", "Internal review"],
];
const roles: Pair[] = [
  ["warehouse_admin", "仓库主管", "Warehouse manager"],
  ["inspector", "质检员", "Inspector"],
  ["reviewer", "复核员", "Reviewer"],
  ["support", "客服", "Support"],
  ["finance", "财务", "Finance"],
  ["super_admin", "超级管理员", "Administrator"],
];
const outcome: Pair[] = [
  ["completed", "已完成", "Completed"],
  ["blocked", "受阻", "Blocked"],
  ["cancelled", "已取消", "Cancelled"],
];
const resultNames: Pair[] = [
  ...outcome,
  ["requested", "待审批", "Pending approval"],
  ["approved", "已批准", "Approved"],
  ["succeeded", "已退款", "Refunded"],
  ["paid", "已支付", "Paid"],
  ["open", "待处理", "Open"],
  ["in_progress", "处理中", "In progress"],
  ["reinspection_in_progress", "复测中", "Retesting"],
  ["closed_with_limitations", "受限结案", "Closed with limitations"],
  ["review_required", "需复核", "Review required"],
];

function PickupCancellationEvidence({ review, l }: { review: Row; l: Language }) {
  const stamp = useWorkspaceStamp();
  const labels: Pair[] = [
    ["packing_handling", "包装及操作费", "Packing and handling"],
    ["domestic_freight", "国内运费", "Domestic freight"],
    ["seller_return", "退货运费", "Seller return freight"],
    ["overdue_storage", "超期保管", "Storage"],
  ];
  return (
    <section style={{ overflowWrap: "anywhere" }} aria-label={l("取件取消核查", "Pickup cancellation review")}>
      <h3>{l("取件取消核查", "Pickup cancellation review")}</h3>
      {review.verified ? (
        <>
          <p>
            <strong>{review.job_code}</strong> · {stamp(review.recorded_at)}
          </p>
          <p>
            {l("已撤回未取件商品", "Uncollected items cancelled")}: <strong>{review.removed_count}</strong>
            {" · "}
            {l("已交接商品", "Items handed over")}: <strong>{review.handed_count}</strong>
            {" · "}
            {l("已交接箱数", "Cartons handed over")}: {review.handed_shipments}
          </p>
          <p style={{ whiteSpace: "pre-wrap" }}>
            {l("取消原因（原文）", "Original cancellation reason")}: {review.reason}
          </p>
          <p className="notice warning">
            {review.handed_count > 0
              ? l("已交接的商品不在本次取消范围，不能按整笔付款退款。", "Items already collected are excluded. Do not refund the entire payment.")
              : l("尚未交接不等于包装等服务未发生。", "No collection does not mean packing or other work was not performed.")}
          </p>
          {review.finance === null && (
            <p role="status" className="notice warning">
              {l(
                "无法核全原账单、收款和分摊，须先对账。",
                "The original statement, payment and allocations could not be reconciled. Verify them first.",
              )}
            </p>
          )}
          {review.finance && (
            <>
              <strong>{l("原收款分摊（不是可退金额）", "Original allocations, not refundable amounts")}</strong>
              {review.finance.charges.map((c: Row) => (
                <div className="card small" key={c.obligation_no} style={{ padding: 10, marginTop: 6 }}>
                  <strong>
                    {c.statement_no} · {c.obligation_no}
                  </strong>
                  <p>
                    {l("原收款编号", "Original payment ID")}: <span className="code">{c.payment_intent_id}</span>
                  </p>
                  <p>
                    {labels.some((a) => a[0] === c.purpose) ? titles(l, labels, c.purpose) : l("原应收", "Original receivable")} ·{" "}
                    {money(c.allocated_cents, c.currency)}
                  </p>
                  <p>
                    {l("退款申请已占用", "Reserved for refunds")}: {money(c.reserved_cents, c.currency)} · {l("已退", "Refunded")}:{" "}
                    {money(c.refunded_cents, c.currency)}
                  </p>
                  {c.shared_payment && <p>{l("此收款还涉及其他费用，不得以整笔金额处理。", "This payment covers multiple charges. Review separately.")}</p>}
                  {c.reconciliation_required && <p>{l("有争议或对账差异，须先核实。", "Reconcile disputes or discrepancies first.")}</p>}
                </div>
              ))}
            </>
          )}
        </>
      ) : (
        <p role="status" className="notice warning">
          {l(
            "原取消记录与交接证据尚未核实。请核对来源，不要以工单标题或同一客户的其他收款代替。",
            "The cancellation and handoff evidence could not be verified. Do not substitute another payment from this customer.",
          )}
        </p>
      )}
      <p>
        {l(
          "请发起财务核实，核对未取商品对应的实际收费和适用规则。此工单不能直接补收、发起通用退款或批准退款。",
          "Request a finance check of the cancelled items, actual charges and applicable policy. This case cannot issue a new bill, request a generic refund or approve one.",
        )}
      </p>
    </section>
  );
}

function pickupReviewError(cause: unknown, l: Language) {
  const code = cause instanceof RequestError ? cause.code : undefined;
  if (code === "PICKUP_FINANCE_REVIEW_PENDING") return l("已有待核财务任务，请刷新查看。", "A finance check is already pending. Refresh this case.");
  if (code === "PICKUP_FINANCE_REVIEW_INVALID")
    return l("请选择未来的财务核实截止时间，不要提交金额。", "Choose a future finance review deadline without entering an amount.");
  if (code === "NETWORK_ERROR") return l("保存结果不确定。保留原内容重试。", "Save not confirmed. Retry with the same details.");
  if (code === "FORBIDDEN") return l("请先确认当前权限及工单负责人。", "Check your access and case assignment.");
  return l("未能登记核实任务，请刷新后核对当前工单。", "Unable to record the review. Refresh and check the current case.");
}

export function Collaboration({ data, actor, l, refresh, canWork }: Context & { canWork: boolean }) {
  const stamp = useWorkspaceStamp();
  const pickup = data.pickup_cancellation_review;
  const [requested, setKind] = useState(pickup ? "finance_check" : "warehouse_verification");
  const [intent, select] = useState("");
  const allowed = pickup ? ["finance_check", "warehouse_verification", "general_internal"] : null;
  const kind = allowed && !allowed.includes(requested) ? "finance_check" : requested;
  const checking = !!pickup && kind === "finance_check";
  const pending = !!pickup && data.collaborations.some((r: Row) => r.collab_type === "finance_check" && !["completed", "cancelled"].includes(r.status));
  const [result, show] = useState("");
  const [release, chooseRelease] = useState("");
  const charge = kind === "scope_supplement_quote";
  const refund = kind === "refund_request";
  const report = ["reinspection_retest", "report_correction"].includes(kind);
  const pi = data.eligible_refunds.find((p: Row) => p.id === intent);
  const progress: Pair[] = [
    ["approval_required", "已受理，待独立核准", "Accepted, awaiting independent authorization"],
    ["source_required", "待核对原报告及测点，尚未派工", "Verify the report and measured points before dispatch"],
    ["scope_required", "尚未派工，须正式范围确认、到账及编译", "Not dispatched: requires scope approval, settlement and compilation"],
    ["reinspection_in_progress", "已派工", "Dispatched"],
    ["awaiting_qa_revision", "待独立复核", "Awaiting independent review"],
    ["outbound_review", "已出库不可实测，待复核替代处理", "Out of custody: review alternatives to physical work"],
    ["closed_with_limitations", "已记录限制并结案", "Closed with limitations"],
    ["published", "修订版已发布，待核实处理结果", "Amendment published, awaiting closure"],
    ["superseded", "已修订结案", "Correction complete"],
    ["revoked", "已撤销", "Revoked"],
  ];
  const evidenceOnly = data.source?.report_release?.intent === "evidence_only";
  const mustVerify = data.follow_up_requires_reinspection_approval !== false;
  const retestBlocked = evidenceOnly || mustVerify;
  const published = (data.eligible_reports as Row[]).filter((r) => r.affected_release_id && r.release_status !== "revoked");
  const releaseStates: Pair[] = [
    ["published", "已发布", "Published"],
    ["under_revision", "修订中", "Under revision"],
    ["superseded_by_revision", "已替代", "Superseded"],
    ["revoked", "已撤销", "Revoked"],
  ];
  const disabled =
    (checking && pending) ||
    (retestBlocked && kind === "reinspection_retest") ||
    (report && !published.length) ||
    (refund && !pi) ||
    ((charge || refund || report) && !data.org_id);
  const join = (op: string) => staff + data.id + "/collaborations" + op;
  return (
    <Panel
      title={l("跨部门协作", "Cross-team work")}
      subtitle={l(
        "协作任务复用真实业务门禁（仓库/QA/财务），协作备注不越权替代退款、改账单或放行实物。",
        "Coordination is distinct from actual business status. Notes cannot refund or release items.",
      )}
    >
      {pickup && <PickupCancellationEvidence review={pickup} l={l} />}
      {pending && (
        <p role="status" className="notice">
          {l("财务核实进行中，请跟进现有任务。", "Finance review pending. Follow the existing task.")}
        </p>
      )}
      {canWork && (
        <details>
          <summary>{pickup ? l("发起取件核实协作", "Request pickup review") : l("发起跨部门协作任务", "Request team action")}</summary>
          {!pickup && mustVerify && !evidenceOnly && (
            <p className="notice" role="status">
              {l(
                "原实物复检申请或样品范围无法核实。可继续处理一般咨询，复检须另行确认授权。",
                "We cannot verify the original retest request or its sample scope. Continue support here, but obtain a separate authorization for a physical retest.",
              )}
            </p>
          )}
          <label className="form">
            {l("业务操作类型", "Business action")}
            <select
              value={kind}
              name="collab_type"
              onChange={(e) => {
                setKind(e.target.value);
                select("");
                chooseRelease("");
                show("");
              }}
            >
              {options(
                l,
                kinds.filter(([id]) => (!allowed || allowed.includes(id)) && id !== "outbound_limitation_review" && (!retestBlocked || id !== "reinspection_retest")),
              ).map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <Form
            key={data.id + kind + data.revision}
            formatError={pickup ? (e) => pickupReviewError(e, l) : undefined}
            label={checking ? l("提交财务核实", "Request finance check") : charge ? l("生成补款账单", "Issue bill") : refund ? l("提交退款申请", "Request refund") : l("提交协作", "Create request")}
            idempotent
            submitDisabled={disabled}
            run={async (f, key) => {
              const amount = Math.round(Number(text(f, "amount")) * 100);
              const selected = report ? published.find((r) => r.affected_release_id === text(f, "report")) : undefined;
              if (report && !selected) throw new Error(l("请选择工单对应的已发布版本。", "Select the published version for this case."));
              const saved = await request(
                join(""),
                "POST",
                {
                  title: text(f, "title"),
                  instructions: text(f, "instructions"),
                  collab_type: kind,
                  assigned_role: text(f, "assigned_role"),
                  business_report_id: selected?.id,
                  affected_release_id: selected?.affected_release_id,
                  due_at: date(f, "due"),
                  correction_kind: kind === "report_correction" ? text(f, "correction") : undefined,
                  severity: report ? text(f, "severity") : undefined,
                  responsibility: report ? text(f, "responsibility") : undefined,
                  supplement_amount_cents: charge ? amount : undefined,
                  supplement_currency: charge ? text(f, "currency") : undefined,
                  payment_intent_id: refund ? intent : undefined,
                  refund_amount_cents: refund ? amount : undefined,
                },
                key,
              );
              chooseRelease("");
              show(titles(l, kinds, saved.collab_type) + " · " + l("已登记", "Recorded"));
              refresh();
            }}
          >
            {report && (
              <>
                {published.length ? (
                  <label>
                    {l("工单对应的已发布版本", "Published version for this case")}
                    <select name="report" required value={release} onChange={(e) => chooseRelease(e.target.value)} style={{ maxWidth: "100%", minWidth: 0 }}>
                      <option value="">{l("请选择并核对原版本", "Select the original version")}</option>
                      {data.eligible_reports.map((r: Row) => (
                        <option key={r.affected_release_id} value={r.affected_release_id} disabled={r.release_status === "revoked"}>
                          {r.order_no} · {r.report_code} · v{r.current_fact_version} · {titles(l, releaseStates, r.release_status)}
                        </option>
                      ))}
                    </select>
                    {published
                      .filter((r) => r.affected_release_id === release)
                      .map((r) => (
                        <small key={r.affected_release_id} style={{ overflowWrap: "anywhere" }}>
                          {r.order_no} · {r.report_code} · v{r.current_fact_version} · {r.release_code} · {titles(l, releaseStates, r.release_status)}
                        </small>
                      ))}
                  </label>
                ) : (
                  <p>{l("没有可核实的已发布版本。请先与客户确认原报告及样品。", "No verified release is available. Confirm the original report and samples with the customer.")}</p>
                )}
                {kind === "report_correction" && (
                  <Select
                    name="correction"
                    label={l("更正类型", "Correction")}
                    choices={options(l, [
                      ["editorial_errata", "文字勘误", "Editorial"],
                      ["major_factual_error", "重大事实错误", "Major factual error"],
                      ["wrong_identity_binding", "实物错误", "Incorrect item"],
                      ["wrong_media_or_leak", "媒体错配或泄露", "Incorrect or disclosed media"],
                    ])}
                  />
                )}
                <Select
                  name="severity"
                  label={l("严重度", "Severity")}
                  choices={options(l, [
                    ["minor", "轻微", "Minor"],
                    ["major", "重大", "Major"],
                    ["critical", "紧急", "Critical"],
                  ])}
                />
                <Select
                  name="responsibility"
                  label={l("责任依据", "Responsibility")}
                  choices={options(l, [
                    ["platform_error", "平台错误", "Platform error"],
                    ["customer_requested", "客户请求", "Customer request"],
                    ["external_change", "外部变化", "External change"],
                  ])}
                />
                <p>{l("已出库实物不得虚报复测。受限结案须有复核权限。", "Never claim retesting after handoff. Closing with limitations requires QA authority.")}</p>
              </>
            )}
            {refund && (
              <>
                {data.eligible_refunds.length ? (
                  <label>
                    {l("对应实付账单与剩余额度", "Settled bill and remaining amount")}
                    <select name="intent" value={intent} onChange={(e) => select(e.target.value)} required>
                      <option value="">{l("选择收款", "Choose payment")}</option>
                      {data.eligible_refunds.map((r: Row) => (
                        <option key={r.id} value={r.id}>
                          {r.statement_no + " · " + money(r.available_cents, r.currency) + " · " + stamp(r.created_at)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p>{l("暂无符合条件的已分摊二次收款。", "No eligible allocated secondary payments.")}</p>
                )}
              </>
            )}
            {charge && <Select name="currency" label={l("账单币种", "Billing currency")} choices={["USD", "CNY"].map((id) => ({ id, label: id }))} />}
            {(charge || refund) && (
              <>
                <p className="notice warning">
                  {!data.org_id
                    ? l("访客未绑定客户，禁止账务操作。", "Unverified guest. Billing unavailable.")
                    : charge
                      ? l("将产生真实待付应收，须有客户依据，不等同收款。", "Creates an unpaid receivable, not a payment. Verify customer authorization.")
                      : l("仅登记正式退款申请，须另行审批，不表示钱已退回。", "Requests approval, not a completed refund.")}
                </p>
                <Field
                  type="number"
                  name="amount"
                  step="0.01"
                  min={0.01}
                  max={pi ? pi.available_cents / 100 : 500000}
                  label={l("金额", "Amount") + " " + (pi?.currency || "")}
                />
              </>
            )}
            {checking ? (
              <p>
                {l("负责岗位：财务（只核实，不发起退款）", "Assigned to finance for verification only. No refund request.")}
                <input type="hidden" name="assigned_role" value="finance" />
              </p>
            ) : (
              <Select
                name="assigned_role"
                label={l("负责岗位", "Team role")}
                choices={options(l, roles)}
                value={report ? "reviewer" : charge || refund || kind === "finance_check" ? "finance" : "warehouse_admin"}
              />
            )}
            <Field name="due" type="datetime-local" label={l("截止时间（本机时区）", "Deadline (local time)")} required={checking} />
            <label>
              {l("任务标题", "Task title")}
              <input name="title" minLength={2} maxLength={160} required />
            </label>
            <label>
              {l("处理要求与依据", "Instructions and grounds")}
              <textarea name="instructions" minLength={2} maxLength={refund ? 400 : 1000} required />
            </label>
            {(charge || refund || report) && (
              <label className="check">
                <input key={report ? release : ""} type="checkbox" required />
                {l("已核实对象、客户依据和本次操作影响", "I verified the item, customer authorization and effect of this action.")}
              </label>
            )}
          </Form>
        </details>
      )}
      {result && (
        <p className="notice" role="status">
          {result}
        </p>
      )}
      {data.collaborations.length === 0 ? (
        <p className="muted" style={{ marginTop: 8 }}>
          {l("当前工单暂无内部协作任务。", "No internal collaboration tasks yet.")}
        </p>
      ) : (
        data.collaborations.map((r: Row) => (
          <article key={r.id} className="card" style={{ padding: 12, marginTop: 10 }}>
            <strong>
              {titles(l, kinds, r.collab_type)} · {r.title}
            </strong>
            <p>{r.instructions}</p>
            <p>
              {l("协作", "Task")} · {titles(l, resultNames, r.status)} · {r.assigned_user_name || titles(l, roles, r.assigned_role) || "—"} ·{" "}
              {stamp(r.due_at)}
            </p>
            {r.linked_code && (
              <p className="notice">
                {r.linked_code} ·{" "}
                {r.reinspection && ["reinspection_retest", "outbound_limitation_review"].includes(r.collab_type)
                  ? titles(l, progress, r.reinspection.stage)
                  : titles(l, resultNames, r.linked_state)}
                {r.linked_amount_cents != null && " · " + money(r.linked_amount_cents, r.linked_currency)}
              </p>
            )}
            {r.reinspection?.jobs?.map((j: Row) => (
              <p key={j.id}>
                {actor.roles.some((role: string) => ["inspector", "reviewer", "warehouse_admin", "super_admin"].includes(role)) ? (
                  <Link href={"/wh/task/" + j.id}>
                    {l("复测任务", "Reinspection")} · {j.item_code}
                  </Link>
                ) : (
                  <strong>
                    {l("复测任务", "Reinspection")} · {j.item_code}
                  </strong>
                )}{" "}
                ·{" "}
                {titles(
                  l,
                  [
                    ["READY", "待领取", "Ready"],
                    ["IN_PROGRESS", "实测中", "In progress"],
                    ["SUBMITTED", "已提交", "Submitted"],
                    ["QA_APPROVED", "复核通过", "Reviewed"],
                    ["VOID", "已取消", "Cancelled"],
                  ],
                  j.state,
                )}{" "}
                · {l("已录入", "Readings")} {j.recorded}/{j.points} · {l("照片", "Photos")} {j.evidence}
                {j.outcome?.map((reading: Row) => (
                  <span key={reading.label} className="small" style={{ display: "block" }}>
                    {l("已独立复核", "Independently reviewed")} · {l(reading.label_zh, reading.label)}: {reading.value} {reading.unit}
                  </span>
                ))}
              </p>
            ))}
            {r.reinspection?.release_code && (
              <p>
                {l("修订交付", "Amended delivery")} · {r.reinspection.release_code}
              </p>
            )}
            {r.outcome_summary && <p>{r.outcome_summary}</p>}
            {canWork &&
              !["completed", "cancelled"].includes(r.status) &&
              (actor.roles.includes("super_admin") || r.assigned_user_id === actor.id || (!r.assigned_user_id && actor.roles.includes(r.assigned_role))) && (
                <details>
                  <summary>{l("记录协作反馈", "Log work outcome")}</summary>
                  <Form
                    idempotent
                    label={l("保存反馈", "Save outcome")}
                    run={async (f, key) => {
                      await request(join("/" + r.id + "/complete"), "POST", { status: text(f, "status"), outcome_summary: text(f, "outcome") }, key);
                      refresh();
                    }}
                  >
                    <Select name="status" label={l("协作结果", "Task outcome")} choices={options(l, outcome)} />
                    <Field name="outcome" label={l("处理说明（不变更关联业务）", "Outcome (not a business action)")} />
                  </Form>
                </details>
              )}
          </article>
        ))
      )}
    </Panel>
  );
}
