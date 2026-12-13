"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { localizePublicPath } from "../packages/core/locale-contract";
import { useLocale } from "./i18n-client";
import { createEstimateHandoff } from "./public-estimate-entry";
import { existingOrderSupportPath, INQUIRY_TOPICS, inquiryEntry } from "./public-inquiry-entry";
import { Empty, ErrorBlock, Form, Panel, request, Tag, text, useLoad } from "./ui";

type StructuredReceipt = {
  inquiry_id: string;
  public_no: string;
  ticket_public_no: string;
  status: string;
  verification_status: string;
  deduplicated?: boolean;
  next_steps_en: string;
  next_steps_zh: string;
};

type ContactConfig = {
  support_email: string;
  whatsapp_enabled: boolean;
  whatsapp_verified: boolean;
  whatsapp_number: string | null;
  whatsapp_url: string | null;
  business_hours_zh: string;
  business_hours_en: string;
  response_sla_zh: string;
  response_sla_en: string;
  timezone: string;
};

type InquiryFields = {
  company?: string;
  category?: string;
  subject?: string;
  description?: string;
  quantity?: string;
};

// Same-tab, one-hop language handoff only. Never put answers, verification codes,
// identity, order references or draft credentials in history or browser storage.
const inquiryHandoff = createEstimateHandoff<{
  fields: InquiryFields;
  email: string;
  receipt?: StructuredReceipt;
  challenge: string | null;
  verified: string | null;
}>();

export function PublicInquiry({ actorKind }: { actorKind?: "staff" | "customer" }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const hrefFor = (base: string) => localizePublicPath(base, locale);
  const searchParams = useSearchParams();
  const entry = inquiryEntry(searchParams);
  const { topic: selectedTopicObj, item: requestedItem } = entry;
  const topic = selectedTopicObj.id;
  const supportPath = existingOrderSupportPath(actorKind);
  const { data, error, reload } = useLoad(topic === "existing" ? null : "/public/inquiry-categories");
  const contactConfigLoad = useLoad("/public/contact-config");
  const contactConfig = contactConfigLoad.data as ContactConfig | undefined;

  const [receipt, setReceipt] = useState<StructuredReceipt>();
  const receiptFocus = useRef<HTMLSpanElement>(null);
  const revealSubmittedReceipt = useRef(false);
  useEffect(() => {
    if (!receipt || !revealSubmittedReceipt.current || !receiptFocus.current) return;
    revealSubmittedReceipt.current = false;
    receiptFocus.current.focus({ preventScroll: true });
    receiptFocus.current.scrollIntoView({ block: "start" });
  }, [receipt]);
  const [fields, setFields] = useState<InquiryFields>({});
  const [emailInput, setEmailInput] = useState<string>("");
  const [verifyChallengeId, setVerifyChallengeId] = useState<string | null>(null);
  const [verifyCode, setVerifyCode] = useState<string>("");
  const [verifyDemoCode, setVerifyDemoCode] = useState<string | null>(null);
  const [verifiedChallengeId, setVerifiedChallengeId] = useState<string | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyMsg, setVerifyMsg] = useState<string | null>(null);
  const submission = useRef<{ payload: string; key: string }>(null);

  const intentKey = (actorKind ?? "visitor") + ":" + entry.search;
  const mounted = useRef(false);
  useEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    const saved = inquiryHandoff.take(locale, intentKey);
    if (saved) {
      setFields(saved.fields);
      setEmailInput(saved.email);
      setReceipt(saved.receipt);
      setVerifyChallengeId(saved.challenge);
      setVerifiedChallengeId(saved.verified);
    }
  }, [intentKey, locale]);

  useEffect(() => {
    const save = (event: Event) => {
      const target = (event as CustomEvent).detail?.locale;
      if (target !== "en-US" && target !== "zh-CN") return;
      if (target === locale || topic === "existing") return;
      inquiryHandoff.stage(target, intentKey, {
        fields, email: emailInput, receipt, challenge: verifyChallengeId, verified: verifiedChallengeId,
      });
    };
    window.addEventListener("qcw:public-language-switch", save);
    return () => window.removeEventListener("qcw:public-language-switch", save);
  }, [locale, topic, intentKey, fields, emailInput, receipt, verifyChallengeId, verifiedChallengeId]);

  useEffect(() => {
    const { pathname, search, hash } = window.location;
    if ((pathname === "/contact" || pathname === "/zh/contact") && searchParams.toString() === new URLSearchParams(search).toString()
      && (search !== entry.search || hash)) {
      window.history.replaceState(null, "", pathname + entry.search);
    }
  }, [entry.search, searchParams]);

  function chooseTopic(next: typeof topic) {
    if (next === topic) return;
    const target = inquiryEntry(searchParams, next);
    window.history.pushState(null, "", hrefFor("/contact") + target.search);
  }

  const supportEmail = contactConfig?.support_email ?? "support@qcwarehouse.com";
  const showWhatsApp = Boolean(
    contactConfig?.whatsapp_enabled &&
      contactConfig?.whatsapp_verified &&
      contactConfig?.whatsapp_url &&
      contactConfig?.whatsapp_number,
  );
  const hoursText = isZh
    ? (contactConfig?.business_hours_zh ?? "周一至周六 09:00–18:00（北京时间）")
    : (contactConfig?.business_hours_en ?? "Mon–Sat 09:00–18:00 (Asia/Shanghai · UTC+8)");
  const slaText = isZh
    ? (contactConfig?.response_sla_zh ?? "1 个工作日内人工回复（非实时在线聊天）")
    : (contactConfig?.response_sla_en ?? "Within 1 Business Day (Async ticket review)");

  async function startEmailVerification() {
    const clean = emailInput.trim().toLowerCase();
    if (!clean || !clean.includes("@")) {
      setVerifyMsg(isZh ? "请先填写有效的联系邮箱。" : "Enter a valid email address first.");
      return;
    }
    setVerifyBusy(true);
    setVerifyMsg(null);
    try {
      const res = (await request("/public/inquiries/verify/start", "POST", {
        email: clean,
        locale,
      })) as { challenge_id: string; masked_email: string; demo_code?: string };
      setVerifyChallengeId(res.challenge_id);
      setVerifiedChallengeId(null);
      setVerifyDemoCode(res.demo_code ?? null);
      setVerifyMsg(
        isZh
          ? `验证码已发送至 ${res.masked_email}（15 分钟有效）。`
          : `Verification code sent to ${res.masked_email} (valid for 15 minutes).`,
      );
    } catch (e: unknown) {
      setVerifyMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setVerifyBusy(false);
    }
  }

  async function confirmEmailVerification() {
    if (!verifyChallengeId || !/^\d{6}$/.test(verifyCode.trim())) {
      setVerifyMsg(isZh ? "请输入 6 位数字验证码。" : "Enter the 6-digit verification code.");
      return;
    }
    setVerifyBusy(true);
    setVerifyMsg(null);
    try {
      const res = (await request("/public/inquiries/verify/confirm", "POST", {
        challenge_id: verifyChallengeId,
        code: verifyCode.trim(),
      })) as { challenge_id: string; verified: boolean };
      if (res.verified) {
        setVerifiedChallengeId(res.challenge_id);
        setVerifyMsg(isZh ? "邮箱已验证，提交咨询后将直接进入正式报价与客服队列。" : "Email verified! Your inquiry will enter the priority review queue.");
      }
    } catch (e: unknown) {
      setVerifyMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setVerifyBusy(false);
    }
  }

  return (
    <>
      <div className="breadcrumb">
        <Link href={hrefFor("/")}>QC Warehouse</Link>
        <span aria-hidden="true">›</span>
        <strong>{isZh ? "联系客服与售前定制咨询" : "Contact & Commercial Inquiries"}</strong>
      </div>

      <section className="pub-page-hero">
        <div className="pub-page-hero-split">
          <div>
            <p className="pub-eyebrow">
              {isZh ? "售前咨询与人工工单服务台（非实时聊天）" : "COMMERCIAL INQUIRY & SUPPORT DESK (NON-REALTIME)"}
            </p>
            <h1>{isZh ? "联系 QC Warehouse 质检支持团队" : "Contact QC Warehouse Inspection Support"}</h1>
            <p style={{ marginBottom: 14 }}>
              {isZh
                ? "欢迎咨询服装类目检查要点、申请 100+ 件批量人工排期报价、了解规划中品类开放计划，或跟进已提交的质检订单。所有咨询均生成真实工单与编号，提交咨询不等于已报价或已下单收费。"
                : "Ask pre-order questions about apparel checkpoints, request custom batch pricing for 100+ items, inquire about planned product categories, or connect with support. Every inquiry creates a tracked request without creating an order or charge."}
            </p>
            <p style={{ marginBottom: 16 }}>
              {isZh ? "官方联系邮箱：" : "Email support at "}
              <a href={`mailto:${supportEmail}`}>{supportEmail}</a>
              {showWhatsApp && contactConfig?.whatsapp_url ? (
                <>
                  {" · "}
                  <a href={contactConfig.whatsapp_url} target="_blank" rel="noopener noreferrer">
                    WhatsApp ({contactConfig.whatsapp_number})
                  </a>
                </>
              ) : null}
            </p>
            <div className="row flexwrap" style={{ gap: 10 }}>
              <Link className="button primary" href="/orders/new">
                {isZh ? "立即自助下单 →" : "Start Self-Serve Order →"}
              </Link>
              <Link className="button" href={hrefFor("/faq")}>
                {isZh ? "浏览常见问题 FAQ" : "Browse Buyer FAQ"}
              </Link>
            </div>
          </div>
          <div className="pub-meta-grid" style={{ margin: 0 }}>
            <div className="pub-meta-cell">
              <span>{isZh ? "预计人工回复时限" : "Response Target"}</span>
              <strong>{slaText}</strong>
            </div>
            <div className="pub-meta-cell">
              <span>{isZh ? "营业服务时段" : "Business Hours"}</span>
              <strong>{hoursText}</strong>
            </div>
            <div className="pub-meta-cell">
              <span>{isZh ? "线上自助下单" : "Self-Serve Online"}</span>
              <strong>{isZh ? "1–100 件实时核价" : "1–100 Units Instant Quote"}</strong>
            </div>
            <div className="pub-meta-cell">
              <span>{isZh ? "人工排期专席" : "Custom Batch Desk"}</span>
              <strong>{isZh ? "101–300+ 件按需排期" : "101–300+ Units Scheduled"}</strong>
            </div>
          </div>
        </div>
      </section>

      <div className="pub-filter-pills" role="group" aria-label={isZh ? "选择咨询主题" : "Select inquiry topic"}>
        {INQUIRY_TOPICS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`pub-filter-pill${topic === item.id ? " active" : ""}`}
            aria-pressed={topic === item.id}
            onClick={() => chooseTopic(item.id)}
          >
            {isZh ? item.labelZh : item.labelEn}
          </button>
        ))}
      </div>

      <div className="detail-layout">
        <div>
          {selectedTopicObj.id === "existing" ? (
            <Panel title={isZh ? selectedTopicObj.labelZh : selectedTopicObj.labelEn}>
              {supportPath ? <>
                <p>{actorKind === "customer"
                  ? (isZh ? "请在客服中心选择关联订单，提交问题或查看已有工单。" : "Select an order in your support center to open a case or follow up on an existing one.")
                  : (isZh ? "请先登录下单时使用的客户账号，再选择对应订单。请勿在公开咨询中填写订单号或个人资料。" : "Sign in with the customer account you used to place the order, then select it in the support center. Keep order numbers and private details out of public inquiries.")}</p>
                <Link className="button primary" href={supportPath} prefetch={false}>
                  {actorKind === "customer"
                    ? (isZh ? "进入我的客服中心" : "Open my support center")
                    : (isZh ? "登录后联系订单客服" : "Sign in for order support")}
                </Link>
              </> : <p>{isZh
                ? "当前是员工会话。请使用您的客户账号登录后查看自己的订单和工单。"
                : "You are signed in as a staff member. Use your customer account to access your own orders and cases."}</p>}
            </Panel>
          ) : receipt ? (
            <Panel title={<span ref={receiptFocus} tabIndex={-1} style={{ display: "block", scrollMarginTop: 100 }}>
              {isZh ? "咨询已登记" : "Inquiry Recorded"}
            </span>}>
              <div className="row flexwrap" style={{ gap: 8, marginBottom: 10 }}>
                <Tag tone="green">{receipt.public_no}</Tag>
                <Tag tone="outline">{receipt.ticket_public_no}</Tag>
                <Tag tone={receipt.verification_status === "unverified" ? "yellow" : "blue"}>
                  {receipt.verification_status === "verified_guest_email"
                    ? (isZh ? "邮箱已验证" : "Email verified")
                    : receipt.verification_status === "authenticated_customer"
                      ? (isZh ? "已登录客户" : "Signed-in customer")
                      : receipt.verification_status === "unverified"
                        ? (isZh ? "邮箱未验证" : "Email not verified")
                        : (isZh ? "咨询已接收" : "Inquiry received")}
                </Tag>
                {receipt.deduplicated && (
                  <Tag tone="outline">{isZh ? "已自动防重合并" : "Deduplicated"}</Tag>
                )}
              </div>
              <p role="status">{isZh ? receipt.next_steps_zh : receipt.next_steps_en}</p>
              <div className="actions" style={{ marginTop: 14 }}>
                <button
                  type="button"
                  className="button sm"
                  onClick={() => {
                    setReceipt(undefined);
                    setFields({});
                    setVerifyDemoCode(null);
                    setVerifyChallengeId(null);
                    setVerifiedChallengeId(null);
                    setVerifyCode("");
                    setVerifyMsg(null);
                  }}
                >
                  {isZh ? "继续发送下一条咨询" : "Send another inquiry"}
                </button>
                <Link className="button sm" href={hrefFor("/catalog")}>
                  {isZh ? "浏览服务目录" : "Browse Services"}
                </Link>
              </div>
            </Panel>
          ) : (
            <Panel title={`${isZh ? "提交咨询" : "Submit Inquiry"} · ${isZh ? selectedTopicObj.labelZh : selectedTopicObj.labelEn}`}>
              {error && (
                <>
                  <ErrorBlock error={error} />
                  <button type="button" className="button sm" onClick={reload}>
                    {isZh ? "重试加载表单" : "Retry loading form"}
                  </button>
                </>
              )}
              {!data && !error && <p role="status" className="muted">{isZh ? "正在加载咨询表单…" : "Loading inquiry form…"}</p>}
              {data &&
                !error &&
                (data.categories.length ? (
                  <Form
                    label={topic === "general"
                      ? (isZh ? "提交常规咨询并获取编号" : "Submit general inquiry")
                      : (isZh ? "提交售前咨询并获取编号" : "Submit Commercial Inquiry")}
                    run={async (f) => {
                      const rawCompany = text(f, "company").trim();
                      const rawSubject = text(f, "subject").trim();
                      const rawBody = text(f, "description").trim();
                      const qtyNum = Math.max(1, Math.floor(Number(text(f, "sample_count")) || 1));
                      let draftToken: string | undefined;
                      try {
                        const stored = window.localStorage.getItem("qcw_anon_estimate_token");
                        if (stored && /^[A-Za-z0-9_-]{32,128}$/.test(stored)) {
                          draftToken = stored;
                        }
                      } catch {
                        // ignore storage access issues
                      }

                      const payload = {
                        email: text(f, "email").toLowerCase(),
                        category_id: text(f, "category_id"),
                        inquiry_type: selectedTopicObj.inquiryType,
                        subject: rawSubject || `${selectedTopicObj.tag} (${qtyNum} items)`,
                        sample_count: qtyNum,
                        description: rawBody,
                        ...(rawCompany ? { contact_company: rawCompany } : {}),
                        source_route: isZh ? "/zh/contact" : "/contact",
                        locale,
                        ...(draftToken ? { anonymous_draft_token: draftToken } : {}),
                        ...(verifiedChallengeId ? { verification_challenge_id: verifiedChallengeId } : {}),
                      };
                      const serialized = JSON.stringify(payload);
                      if (submission.current?.payload !== serialized) {
                        submission.current = { payload: serialized, key: crypto.randomUUID() };
                      }
                      const savedReceipt = (await request("/public/inquiries/structured", "POST", payload, submission.current.key)) as StructuredReceipt;
                      revealSubmittedReceipt.current = true;
                      setReceipt(savedReceipt);
                    }}
                  >
                    <div className="fields">
                      <label>
                        {isZh ? "联系邮箱" : "Business email"}
                        <input
                          name="email"
                          type="email"
                          placeholder="you@brand.com"
                          required
                          maxLength={254}
                          autoComplete="email"
                          value={emailInput}
                          onChange={(e) => {
                            setEmailInput(e.target.value);
                            setVerifyChallengeId(null);
                            setVerifiedChallengeId(null);
                            setVerifyCode("");
                            setVerifyDemoCode(null);
                            setVerifyMsg(null);
                          }}
                        />
                      </label>
                      <label>
                        {isZh ? "相关商品类目" : "Closest product category"}
                        <select name="category_id" required value={fields.category ?? data.categories[0]?.id ?? ""}
                          onChange={(e) => setFields({ ...fields, category: e.target.value })}>
                          {data.categories.map((c: { id: string; label: string; label_zh?: string | null }) => (
                            <option key={c.id} value={c.id}>{isZh ? c.label_zh || c.label : c.label}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {isZh ? "预计检验件数" : "Estimated item quantity"}
                        <input
                          name="sample_count"
                          type="number"
                          min={1}
                          max={100000}
                          step={1}
                          required
                          value={fields.quantity ?? entry.quantity}
                          onChange={(e) => setFields({ ...fields, quantity: e.target.value })}
                        />
                      </label>
                      <label>
                        {isZh ? "品牌 / 店铺名称（选填）" : "Brand / store name (optional)"}
                        <input
                          name="company"
                          value={fields.company ?? ""}
                          onChange={(e) => setFields({ ...fields, company: e.target.value })}
                          type="text"
                          maxLength={120}
                          placeholder={isZh ? "例如：独立品牌 / Shopify 店铺名" : "Your company or Shopify store"}
                        />
                      </label>
                    </div>

                    {/* Optional Visitor Email Verification */}
                    <div className="line-note" style={{ marginTop: 12, display: "grid", gap: 8 }}>
                      <div className="row flexwrap" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <span className="small">
                          <strong>{isZh ? "可选：验证联系邮箱（推荐）" : "Optional: Verify Email Ownership (Recommended)"}</strong>
                          {verifiedChallengeId
                            ? isZh
                              ? " — 已验证 ✓"
                              : " — Verified ✓"
                            : isZh
                              ? "（未验证咨询将进入受控待确认队列，不会自动绑定账号）"
                              : " (Unverified inquiries enter a controlled confirmation queue)"}
                        </span>
                        {!verifiedChallengeId && (
                          <button type="button" className="button sm" disabled={verifyBusy} onClick={() => void startEmailVerification()}>
                            {verifyBusy ? (isZh ? "发送中…" : "Sending…") : (isZh ? "发送 6 位验证码" : "Send 6-Digit Code")}
                          </button>
                        )}
                      </div>
                      {verifyChallengeId && !verifiedChallengeId && (
                        <div className="row flexwrap" style={{ gap: 8, alignItems: "center" }}>
                          <input
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            value={verifyCode}
                            onChange={(e) => setVerifyCode(e.target.value)}
                            placeholder={isZh ? "输入 6 位验证码" : "6-digit code"}
                            style={{ maxWidth: 160 }}
                          />
                          <button type="button" className="button sm primary" disabled={verifyBusy} onClick={() => void confirmEmailVerification()}>
                            {isZh ? "确认验证" : "Verify Code"}
                          </button>
                          {verifyDemoCode && <span className="small code">Demo: {verifyDemoCode}</span>}
                        </div>
                      )}
                      {verifyMsg && <p className="small" role="status" style={{ margin: 0 }}>{verifyMsg}</p>}
                    </div>

                    <label style={{ marginTop: 12 }}>
                      {isZh ? "咨询主题" : "Subject"}
                      <input
                        name="subject"
                        type="text"
                        required
                        minLength={2}
                        maxLength={150}
                        value={fields.subject ?? (isZh ? selectedTopicObj.labelZh : selectedTopicObj.labelEn)}
                        onChange={(e) => setFields({ ...fields, subject: e.target.value })}
                      />
                    </label>

                    <label style={{ marginTop: 12 }}>
                      {isZh ? "请描述您的需求或问题" : "How can our inspection team help?"}
                      <textarea
                        name="description"
                        required
                        minLength={4}
                        maxLength={2000}
                        value={fields.description ?? (requestedItem
                          ? (isZh ? `咨询品类开通状态与质检可行性：${requestedItem.nameZh}。 ` : `Inquiring about category readiness and inspection feasibility for: ${requestedItem.name}. `)
                          : "")}
                        onChange={(e) => setFields({ ...fields, description: e.target.value })}
                        placeholder={
                          isZh
                            ? "请说明商品品类、预计数量、重点核验尺寸/工艺及期望交付时间…"
                            : "Share your product type, approximate sample or batch size, checkpoints, and target delivery window…"
                        }
                      />
                    </label>
                    <small>
                      {isZh
                        ? "提交咨询不会自动创建收费订单；相同内容的重复提交将被自动防重合并。"
                        : "Submitting an inquiry never creates a paid order; duplicate submissions are automatically deduplicated."}
                    </small>
                  </Form>
                ) : (
                  <Empty>{isZh ? "暂无可用的公开咨询分类。" : "Public inquiry categories are currently unavailable."}</Empty>
                ))}
            </Panel>
          )}
        </div>

        <aside style={{ display: "grid", gap: 16 }}>
          <Panel title={isZh ? "下单前我们可以为您确认" : "What We Can Confirm Before You Order"}>
            <ul className="pub-check-list" style={{ marginTop: 0 }}>
              <li>
                <b className="mark-ok">✓</b>
                <span>{isZh ? "您的成衣版型最匹配的细分质检模板与测量部位" : "Which apparel template fits your garment construction"}</span>
              </li>
              <li>
                <b className="mark-ok">✓</b>
                <span>{isZh ? "101–300+ 件中小批量全检的工台产能与排期交期" : "Studio bench capacity & turnaround for 101–300+ item runs"}</span>
              </li>
              <li>
                <b className="mark-ok">✓</b>
                <span>{isZh ? "结构化人工报价（含正式有效期、不可变版本与受控只读链接）" : "Structured manual quotes with formal validity, immutable versions & read-only guest link"}</span>
              </li>
              <li>
                <b className="mark-no">—</b>
                <span>{isZh ? "我们不提供代采付款、工厂整批验厂、破坏性化学测试或代与卖家谈赔" : "We cannot source suppliers, pay sellers, perform lab chemical tests, or negotiate seller refunds"}</span>
              </li>
            </ul>
          </Panel>

          <Panel title={isZh ? "常用自助服务入口" : "Self-Serve Shortcuts"}>
            <p className="small muted">
              {isZh
                ? "标准服装（1–100 件逐件检验或 2–3 件横向对比）无需等待报价，可立即在线创建订单。"
                : "Ready to inspect standard Apparel (1–100 items or 2–3 sample comparison)? You can start immediately without waiting for a manual quote."}
            </p>
            <div className="actions" style={{ marginTop: 10 }}>
              <Link className="button primary sm" href="/orders/new">{isZh ? "立即下单 →" : "Start Inspection →"}</Link>
              <Link className="button sm" href={hrefFor("/pricing")}>{isZh ? "费用试算器" : "Fee Estimator"}</Link>
              <Link className="button sm" href={hrefFor("/faq")}>{isZh ? "阅读 FAQ" : "Read FAQ"}</Link>
            </div>
          </Panel>
        </aside>
      </div>
    </>
  );
}
