import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { inquiryHref, inquirySource, linkedInquiry, sameInquiry } from "../app/inquiry-reference";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";

const target = process.env.TEST_DATABASE_URL;
assert(target, "Set TEST_DATABASE_URL to an isolated qcw_test database.");
const targetUrl = URL.parse(target);
assert(targetUrl && ["postgres:", "postgresql:"].includes(targetUrl.protocol), "Expected a PostgreSQL test URL.");
const databaseName = decodeURIComponent(targetUrl.pathname.slice(1));
assert(/^qcw_test(?:-[a-z0-9-]+)?$/.test(databaseName), "Use a dedicated qcw_test database.");
const appDatabase = process.env.DATABASE_URL ? URL.parse(process.env.DATABASE_URL) : null;
assert.notEqual(
  databaseName,
  appDatabase && decodeURIComponent(appDatabase.pathname.slice(1)),
  "The test database must be separate from the application database.",
);

process.env.DATABASE_URL = target;
process.env.QCW_DEMO = "1";
Object.assign(process.env, { NODE_ENV: "test" });
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool } = await import("../packages/db");
const { requireStaffMfa, session: issueStaffSession } = await import("../packages/core/auth");
const { canOpenStaffPage, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { default: robots } = await import("../app/robots");
const { ReadOnlyQuoteTerms, inquiryQuoteGroups, draftQuoteItems, draftQuoteScope } = await import("../app/admin-inquiries");
const { verifiedQuoteSelection, CustomerQuoteScope } = await import("../app/customer-manual-quotes");
const { PublicQuoteRows, quoteTurnaround, manualQuoteServiceLabel } = await import("../app/public-manual-quote");
const { LocaleContext } = await import("../app/locale-context");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async fetch(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method === "GET"
          ? {}
          : {
              origin: appOrigin,
              ...(csrf ? { "x-csrf-token": csrf } : {}),
              "idempotency-key": key,
            }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, path.split("?")[0]);
    for (const c of res.headers.getSetCookie()) {
      const [nv] = c.split(";");
      const idx = nv.indexOf("=");
      if (idx > 0) this.jar.set(nv.slice(0, idx), nv.slice(idx + 1));
    }
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : null;
    assert.equal(res.status, expected, `${method} ${path} expected ${expected} got ${res.status}: ${text}`);
    return { body: parsed, headers: res.headers };
  }
  async loginWithMfa(email: string, freshMfa = true) {
    const { body: otp } = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const { body: out } = await this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code }, "POST", 200);
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(
        freshMfa
          ? "update sessions set mfa_at = now() where token_hash = $1"
          : "update sessions set mfa_at = now() - interval '2 hours' where token_hash = $1",
        [sha256(cookie)],
      );
    }
    return out;
  }
}

before(async () => {
  const actual = await pool.query<{ name: string }>("select current_database() name");
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query("delete from verification_challenges where target_email::text = any($1::text[])", [
    ["admin@qcw.test", "inspector@qcw.test", "reviewer@qcw.test", "receiving@qcw.test", "customer@qcw.test"],
  ]);
});

after(async () => {
  await pool.end();
});

test("1. Visitor email verification, structured inquiry submission, duplicate suppression & legacy compatibility", async () => {
  const guest = new Client();
  const { body: catRes } = await guest.fetch("/public/inquiry-categories");
  assert(catRes.categories.length >= 1, "Expected at least 1 inquiry category");
  const categoryId = catRes.categories[0].id as string;

  // Start guest email verification
  const { body: verifyStart } = await guest.fetch(
    "/public/inquiries/verify/start",
    { email: "buyer.custom@example.com", locale: "en-US" },
    "POST",
    202,
  );
  assert(verifyStart.challenge_id);
  assert.equal(verifyStart.masked_email, "bu***@example.com");
  assert(/^\d{6}$/.test(verifyStart.demo_code), "Demo mode should return 6-digit demo_code");

  // Wrong code rejected with 400 and increments attempts
  await guest.fetch(
    "/public/inquiries/verify/confirm",
    { challenge_id: verifyStart.challenge_id, code: "000000" === verifyStart.demo_code ? "999999" : "000000" },
    "POST",
    400,
  );
  const attemptsRow = (
    await pool.query<{ attempts: number }>("select attempts from inquiry_verification_challenges where id = $1", [verifyStart.challenge_id])
  ).rows[0];
  assert.equal(attemptsRow.attempts, 1);

  // Correct code verifies cleanly
  const { body: verified } = await guest.fetch(
    "/public/inquiries/verify/confirm",
    { challenge_id: verifyStart.challenge_id, code: verifyStart.demo_code },
    "POST",
    200,
  );
  assert.equal(verified.verified, true);

  // Submit verified structured inquiry
  const payload = {
    email: "buyer.custom@example.com",
    category_id: categoryId,
    inquiry_type: "over_online_limit",
    subject: "150-piece winter jacket batch inspection",
    description: "Need piece-by-piece visual workmanship and 5-point flat measurement for 150 down jackets.",
    sample_count: 150,
    contact_company: "Northwind Apparel",
    source_route: "/contact",
    locale: "en-US",
    verification_challenge_id: verifyStart.challenge_id,
  };
  const { body: inq1 } = await guest.fetch("/public/inquiries/structured", payload, "POST", 201);
  assert(inq1.public_no.startsWith("INQ-"));
  assert(inq1.ticket_public_no.startsWith("C-"));
  assert.equal(inq1.verification_status, "verified_guest_email");
  assert.equal(inq1.status, "new");
  assert.equal(inq1.deduplicated, false);
  assert.equal(inq1.is_formal_quote, false);
  assert.equal(inq1.is_order_created, false);

  // Duplicate submission (even with a brand new Idempotency-Key) MUST NOT create a second ticket or inquiry!
  const { body: inqDup } = await guest.fetch(
    "/public/inquiries/structured",
    { ...payload, verification_challenge_id: undefined },
    "POST",
    200,
    randomUUID(),
  );
  assert.equal(inqDup.deduplicated, true);
  assert.equal(inqDup.inquiry_id, inq1.inquiry_id);
  assert.equal(inqDup.public_no, inq1.public_no);
  const countCheck = (
    await pool.query<{ n: number }>("select count(*)::int as n from inquiry_requests where id = $1 or subject = $2", [
      inq1.inquiry_id,
      payload.subject,
    ])
  ).rows[0];
  assert.equal(countCheck.n, 1, "Duplicate submission must not create multiple inquiry records");

  // Unverified guest inquiry (even if using an existing customer email!) enters awaiting_verification and NEVER auto-binds org_id
  const unverifiedGuest = new Client();
  const { body: unverifiedInq } = await unverifiedGuest.fetch(
    "/public/inquiries/structured",
    {
      email: "customer@qcw.test",
      inquiry_type: "pre_sales_custom",
      subject: "Custom hoodie batch quote",
      description: "Asking about 80 hoodies with embroidery check.",
      sample_count: 80,
      source_route: "/zh/contact",
      locale: "zh-CN",
    },
    "POST",
    201,
  );
  assert.equal(unverifiedInq.verification_status, "unverified");
  assert.equal(unverifiedInq.status, "awaiting_verification");
  const unverifiedRow = (
    await pool.query<{ org_id: string | null }>("select org_id from inquiry_requests where id = $1", [unverifiedInq.inquiry_id])
  ).rows[0];
  assert.equal(unverifiedRow.org_id, null, "Unverified guest inquiry must never auto-bind to an existing customer org");

  // Legacy POST /public/inquiries remains 100% backward compatible
  const { body: legacy } = await guest.fetch(
    "/public/inquiries",
    {
      email: "legacy.buyer@example.com",
      category_id: categoryId,
      sample_count: 20,
      description: "Legacy inquiry endpoint compatibility check.",
    },
    "POST",
    201,
  );
  assert(legacy.public_no.startsWith("C-"));
});

test("2. PAGE-M49 RBAC, structured manual quote lifecycle, non-author SoD + MFA send, immutable snapshots & superseding", async () => {
  // Route & staffTabs contract check (must preserve existing workflow.test.mts contracts!)
  const m49Route = resolvePortalRoute("/admin/inquiries");
  assert(m49Route && m49Route.area === "admin" && m49Route.view === "admin-inquiries");
  assert.equal(canOpenStaffPage("/admin/inquiries", m49Route, ["super_admin"]), true);
  assert.equal(canOpenStaffPage("/admin/inquiries", m49Route, ["support"]), true);
  assert.equal(canOpenStaffPage("/admin/inquiries", m49Route, ["reviewer"]), true);
  assert.equal(canOpenStaffPage("/admin/inquiries", m49Route, ["receiver"]), false);
  assert.deepEqual(
    staffTabs("admin", ["support"]).map(([p]) => p),
    ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"],
  );

  const admin = new Client();
  await admin.loginWithMfa("admin@qcw.test", true);
  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test", true);
  const staleReviewer = new Client();
  await staleReviewer.loginWithMfa("reviewer@qcw.test", false);
  const receiver = new Client();
  await receiver.loginWithMfa("receiving@qcw.test", true);
  const customer = new Client();
  await customer.loginWithMfa("customer@qcw.test", true);

  // RBAC: customer and receiver cannot access /staff/admin/inquiries
  await customer.fetch("/staff/admin/inquiries", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/inquiries", undefined, "GET", 403);

  const { body: listRes } = await admin.fetch("/staff/admin/inquiries");
  assert(listRes.inquiries.length >= 2);
  const targetInquiry = listRes.inquiries.find((i: { subject: string }) => i.subject.includes("150-piece winter jacket"));
  assert(targetInquiry, "Expected verified inquiry in admin queue");

  // Reviewer sees masked contact email, while super_admin sees decrypted contact_email
  const { body: revDetail } = await reviewer.fetch(`/staff/admin/inquiries/${targetInquiry.id}`);
  assert.equal(revDetail.inquiry.contact_email, undefined, "Reviewer should not receive unmasked contact_email");
  const { body: adminDetail } = await admin.fetch(`/staff/admin/inquiries/${targetInquiry.id}`);
  assert.equal(adminDetail.inquiry.contact_email, "buyer.custom@example.com");

  // A case link must resolve by both identifiers, not a similar subject, contact or first result.
  const { body: sourceCase } = await admin.fetch(`/staff/support/tickets/${targetInquiry.ticket_id}`);
  assert(sourceCase.inquiry);
  const href = inquiryHref(sourceCase.public_no, sourceCase.id);
  assert(href);
  const params = new URL(href, appOrigin).searchParams;
  const source = inquirySource(params);
  assert(source);
  const { body: hits } = await admin.fetch("/staff/admin/inquiries?q=" + source.ticket_public_no);
  const row = linkedInquiry(hits.inquiries, source);
  assert(row && sameInquiry(row, adminDetail.inquiry));
  const unrelated = { ...row, ticket_id: randomUUID(), ticket_public_no: "C-OTHER", id: randomUUID(), public_no: "INQ-OTHER", subject: source.ticket_public_no };
  assert.equal(linkedInquiry([unrelated, row], source), row);
  assert.equal(linkedInquiry([unrelated], source), null);
  assert.equal(linkedInquiry([row, { ...row }], source), null);
  assert.equal(linkedInquiry([row], { ...source, ticket_id: randomUUID() }), null);
  assert.equal(sameInquiry(row, { ...row, id: randomUUID() }), false);
  assert.equal(inquirySource(new URLSearchParams("ticket=C-12345")), false);
  params.append("ticket", source.ticket_public_no);
  assert.equal(inquirySource(params), false);

  const futureValidUntil = new Date(Date.now() + 7 * 86_400_000).toISOString();

  // Reject XSS, bad line math, and past valid_until with 422
  await admin.fetch(
    `/staff/admin/inquiries/${targetInquiry.id}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "BAD_MATH",
          service_type: "inspection",
          label_en: "Broken math",
          label_zh: "金额错误",
          quantity: 10,
          unit_cents: 1000,
          amount_cents: 9999,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "Valid scope",
      scope_summary_zh: "有效范围",
      valid_until: futureValidUntil,
    },
    "POST",
    422,
  );
  await admin.fetch(
    `/staff/admin/inquiries/${targetInquiry.id}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "XSS_LINE",
          service_type: "inspection",
          label_en: "<script>alert(1)</script>",
          label_zh: "测试",
          quantity: 1,
          unit_cents: 1000,
          amount_cents: 1000,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "Valid scope",
      scope_summary_zh: "有效范围",
      valid_until: futureValidUntil,
    },
    "POST",
    422,
  );
  await admin.fetch(
    `/staff/admin/inquiries/${targetInquiry.id}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "PAST_DATE",
          service_type: "inspection",
          label_en: "Jacket inspection",
          label_zh: "羽绒服检验",
          quantity: 10,
          unit_cents: 2500,
          amount_cents: 25000,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "Valid scope",
      scope_summary_zh: "有效范围",
      valid_until: new Date(Date.now() - 60_000).toISOString(),
    },
    "POST",
    422,
  );

  // Admin creates valid structured manual quote v1 draft (with internal_cost_note that must NEVER leak!)
  const { body: q1Draft } = await admin.fetch(
    `/staff/admin/inquiries/${targetInquiry.id}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "APPAREL_JACKET_150",
          service_type: "inspection",
          product_type_code: "outerwear_jacket",
          label_en: "Piece-by-Piece Down Jacket Inspection (150 pcs)",
          label_zh: "羽绒服逐件检验（150 件）",
          quantity: 150,
          unit_cents: 2200,
          amount_cents: 330000,
          is_manual_override: true,
          override_reason: "Approved batch bench rate for 150-unit jacket run",
        },
      ],
      discount_cents: 10000,
      manual_price_justification: "Approved batch scheduling discount for 150 identical SKU jackets",
      scope_summary_en: "Full visual workmanship and 5-point flat measurement across 150 winter jackets.",
      scope_summary_zh: "150 件冬季羽绒服逐件外观工艺及 5 点平铺尺寸实测。",
      executable_capabilities: ["visual_workmanship", "flat_measurement"],
      exclusions_en: "No destructive down-fill lab testing; outbound domestic freight billed separately.",
      exclusions_zh: "不含破坏性羽绒实验室检测；检后国内运费另计。",
      turnaround_business_days: 5,
      terms_conditions_en: "Valid for 7 days; turnaround starts after physical arrival of all 150 units.",
      terms_conditions_zh: "报价有效期 7 天；工期自 150 件全部到仓点收后起算。",
      internal_cost_note: "SECRET_INTERNAL_BENCH_COST_420_CNY",
      valid_until: futureValidUntil,
    },
    "POST",
    201,
  );
  assert.equal(q1Draft.quote.current_version, 1);
  assert.equal(q1Draft.quote.total_cents, 320000);
  assert.equal(q1Draft.quote.status, "draft");

  // Submit for review by admin
  const { body: q1Sub } = await admin.fetch(
    `/staff/admin/manual-quotes/${q1Draft.quote.id}/submit`,
    { expected_revision: q1Draft.quote.revision, note: "Ready for reviewer approval" },
    "POST",
    200,
  );
  assert.equal(q1Sub.quote.status, "in_review");
  const { body: review } = await reviewer.fetch(`/staff/admin/inquiries/${targetInquiry.id}`);
  const submitted = review.quotes.find((q: { id: string }) => q.id === q1Draft.quote.id);
  assert.equal(submitted.revision, q1Sub.quote.revision);
  function renderTerms(quote: Parameters<typeof ReadOnlyQuoteTerms>[0]["quote"], locale: "en-US" | "zh-CN") {
    return renderToStaticMarkup(createElement(LocaleContext.Provider, {
      value: { locale, saving: false, switchLocale: async () => {} },
    }, createElement(ReadOnlyQuoteTerms, { quote })));
  }
  const originalTerms = renderTerms(submitted, "en-US");
  for (const text of ["Quantity: 150", "Unit price: $22.00 USD", "Line total: $3300.00 USD", "Discount: $100.00 USD",
    "Total: $3200.00 USD", "Turnaround (business days): 5", "羽绒服逐件检验（150 件）", "Piece-by-Piece Down Jacket Inspection",
    submitted.scope_summary_en, submitted.scope_summary_zh, submitted.exclusions_en, submitted.exclusions_zh,
    submitted.terms_conditions_en, submitted.terms_conditions_zh]) assert(originalTerms.includes(text), text);
  assert.doesNotMatch(originalTerms, /SECRET_INTERNAL_BENCH_COST|<input|<button|<textarea/);
  assert.match(renderTerms(submitted, "zh-CN"), /交期（工作日）: 5/);
  assert.match(originalTerms, /Product: outerwear_jacket/);

  // Non-author SoD: admin cannot self-approve & send (403)
  await admin.fetch(
    `/staff/admin/manual-quotes/${q1Draft.quote.id}/approve-send`,
    { expected_revision: q1Sub.quote.revision },
    "POST",
    403,
  );

  // Stale MFA reviewer cannot approve & send (403 STAFF_REAUTH_REQUIRED)
  await staleReviewer.fetch(
    `/staff/admin/manual-quotes/${q1Draft.quote.id}/approve-send`,
    { expected_revision: q1Sub.quote.revision },
    "POST",
    403,
  );

  // Fresh MFA reviewer approves & sends v1!
  const { body: q1Sent } = await reviewer.fetch(
    `/staff/admin/manual-quotes/${q1Draft.quote.id}/approve-send`,
    { expected_revision: q1Sub.quote.revision, note: "Verified capacity and rates" },
    "POST",
    200,
  );
  assert.equal(q1Sent.quote.status, "sent");
  assert(q1Sent.guest_view_token && q1Sent.guest_view_token.length >= 32);
  assert(q1Sent.guest_view_path.startsWith("/quotes/manual/"));
  assert(q1Sent.version_snapshot.snapshot_hash);
  const { body: issued } = await reviewer.fetch(`/staff/admin/inquiries/${targetInquiry.id}`);
  const version = issued.versions.find((v: {id: string}) => v.id === q1Sent.version_snapshot.id);
  assert.equal(version.snapshot_hash, q1Sent.version_snapshot.snapshot_hash);
  assert.equal(renderTerms(version.snapshot, "en-US"), originalTerms);

  // DB Immutability Trigger: UPDATE or DELETE on structured_manual_quote_versions MUST fail!
  await assert.rejects(
    () =>
      pool.query("update structured_manual_quote_versions set total_cents = 1 where id = $1", [
        q1Sent.version_snapshot.id,
      ]),
    /immutable/i,
  );
  await assert.rejects(
    () => pool.query("delete from structured_manual_quote_versions where id = $1", [q1Sent.version_snapshot.id]),
    /immutable/i,
  );

  // Sent quote cannot be edited in place (409 QUOTE_IMMUTABLE)
  await admin.fetch(
    `/staff/admin/inquiries/${targetInquiry.id}/quotes`,
    {
      quote_id: q1Draft.quote.id,
      expected_revision: q1Sent.quote.revision,
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "TRY_EDIT",
          service_type: "inspection",
          label_en: "Edit attempt",
          label_zh: "尝试篡改",
          quantity: 1,
          unit_cents: 100,
          amount_cents: 100,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "Attempt",
      scope_summary_zh: "尝试",
      valid_until: futureValidUntil,
    },
    "POST",
    409,
  );

  // Draft v2 and send it -> automatically supersedes v1!
  const { body: q2Draft } = await admin.fetch(
    `/staff/admin/inquiries/${targetInquiry.id}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "APPAREL_JACKET_150_V2",
          service_type: "inspection",
          label_en: "Piece-by-Piece Down Jacket Inspection v2 (150 pcs)",
          label_zh: "羽绒服逐件检验 v2（150 件）",
          quantity: 150,
          unit_cents: 2100,
          amount_cents: 315000,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "Updated v2 quote for 150 jackets.",
      scope_summary_zh: "更新后的 150 件羽绒服 v2 报价。",
      valid_until: futureValidUntil,
    },
    "POST",
    201,
  );
  assert.equal(q2Draft.quote.current_version, 2);
  const { body: q2Sub } = await admin.fetch(
    `/staff/admin/manual-quotes/${q2Draft.quote.id}/submit`,
    { expected_revision: q2Draft.quote.revision },
    "POST",
    200,
  );
  const { body: q2Sent } = await reviewer.fetch(
    `/staff/admin/manual-quotes/${q2Draft.quote.id}/approve-send`,
    { expected_revision: q2Sub.quote.revision },
    "POST",
    200,
  );
  assert.equal(q2Sent.superseded_quotes.length, 1);
  assert.equal(q2Sent.superseded_quotes[0].id, q1Draft.quote.id);

  // Store tokens on DB check via Test 3 below by passing through a fresh quote flow
  const anon = new Client();
  // Old v1 link now shows status='superseded', can_decline=false, and POST decline is rejected with 409!
  const { body: v1View } = await anon.fetch(`/public/manual-quotes/${q1Sent.guest_view_token}`);
  assert.equal(v1View.status, "superseded");
  assert.equal(v1View.can_decline, false);
  await anon.fetch(
    `/public/manual-quotes/${q1Sent.guest_view_token}/decline`,
    { reason: "Trying to decline superseded v1" },
    "POST",
    409,
  );

  // Active v2 link: verify GET prefetch zero side effects & anonymous safety!
  const beforeRow = (
    await pool.query("select status, revision, updated_at, declined_at from structured_manual_quotes where id = $1", [q2Draft.quote.id])
  ).rows[0];
  const beforeOrders = (await pool.query<{ n: number }>("select count(*)::int as n from orders")).rows[0].n;

  for (let i = 0; i < 3; i++) {
    const { body: view, headers } = await anon.fetch(`/public/manual-quotes/${q2Sent.guest_view_token}`);
    assert.equal(view.status, "sent");
    assert.equal(view.version, 2);
    assert.equal(view.total_cents, 315000);
    assert.equal(view.line_items[0].product_type_code, null, "An unbound consultation must never be inferred from earlier quotes");
    assert.equal(view.product_binding_hash, undefined);
    assert.equal(view.can_decline, true);
    assert.equal(view.can_claim_into_order, false);
    assert.equal(view.is_formal_order, false);
    assert.equal(view.payment_required_now, false);
    assert(headers.get("cache-control")?.includes("no-store"));
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.equal(headers.get("x-robots-tag"), "noindex, nofollow");
    const serialized = JSON.stringify(view);
    assert(!serialized.includes("SECRET_INTERNAL_BENCH_COST"), "Internal cost note must never leak to guest view");
    assert(!serialized.includes("buyer.custom@example.com"), "Raw contact email must be masked in guest view");
  }

  const afterRow = (
    await pool.query("select status, revision, updated_at, declined_at from structured_manual_quotes where id = $1", [q2Draft.quote.id])
  ).rows[0];
  const afterOrders = (await pool.query<{ n: number }>("select count(*)::int as n from orders")).rows[0].n;
  assert.deepEqual(afterRow, beforeRow, "Repeated GET prefetches must have ZERO DB side effects");
  assert.equal(afterOrders, beforeOrders, "GET prefetch must never create an order");

  // Explicit POST decline by guest succeeds, updates quote & inquiry to declined, and blocks second decline (409)
  const { body: declined } = await anon.fetch(
    `/public/manual-quotes/${q2Sent.guest_view_token}/decline`,
    { reason: "Supplier delayed shipment to next quarter" },
    "POST",
    200,
  );
  assert.equal(declined.status, "declined");
  assert.equal(declined.declined_reason, "Supplier delayed shipment to next quarter");

  await anon.fetch(
    `/public/manual-quotes/${q2Sent.guest_view_token}/decline`,
    { reason: "Second decline attempt" },
    "POST",
    409,
    randomUUID(),
  );
});

test("3. Expired quote GET zero-side-effect read, POST decline 409 QUOTE_EXPIRED, staff withdraw & robots.txt disallow", async () => {
  const admin = new Client();
  await admin.loginWithMfa("admin@qcw.test", true);
  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test", true);
  const anon = new Client();

  const { body: listRes } = await admin.fetch("/staff/admin/inquiries");
  const inq = listRes.inquiries.find((i: { subject: string }) => i.subject.includes("Custom hoodie"));
  assert(inq);

  // Draft, submit, approve-send a quote, then backdate valid_until in DB to test expiry
  const { body: qDraft } = await admin.fetch(
    `/staff/admin/inquiries/${inq.id}/quotes`,
    {
      currency: "USD",
      locale: "zh-CN",
      line_items: [
        {
          code: "HOODIE_80",
          service_type: "inspection",
          label_en: "Hoodie Inspection (80 pcs)",
          label_zh: "卫衣逐件检验（80 件）",
          quantity: 80,
          unit_cents: 1800,
          amount_cents: 144000,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "80 hoodies visual & embroidery check.",
      scope_summary_zh: "80 件卫衣外观与刺绣查验。",
      valid_until: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    },
    "POST",
    201,
  );
  const { body: qSub } = await admin.fetch(
    `/staff/admin/manual-quotes/${qDraft.quote.id}/submit`,
    { expected_revision: qDraft.quote.revision },
    "POST",
    200,
  );
  const { body: qSent } = await reviewer.fetch(
    `/staff/admin/manual-quotes/${qDraft.quote.id}/approve-send`,
    { expected_revision: qSub.quote.revision },
    "POST",
    200,
  );

  await pool.query("update structured_manual_quotes set valid_until = now() - interval '5 minutes' where id = $1", [qDraft.quote.id]);

  // GET returns effective status='expired' WITHOUT mutating stored_status!
  const { body: expView } = await anon.fetch(`/public/manual-quotes/${qSent.guest_view_token}`);
  assert.equal(expView.status, "expired");
  assert.equal(expView.can_decline, false);
  const storedAfterGet = (
    await pool.query<{ status: string }>("select status from structured_manual_quotes where id = $1", [qDraft.quote.id])
  ).rows[0];
  assert.equal(storedAfterGet.status, "sent", "GET prefetch on expired quote must not mutate DB row");

  // POST decline on expired quote returns 409 QUOTE_EXPIRED
  const { body: expDeclineErr } = await anon.fetch(
    `/public/manual-quotes/${qSent.guest_view_token}/decline`,
    { reason: "Late decline" },
    "POST",
    409,
  );
  assert.equal(expDeclineErr.error.code, "QUOTE_EXPIRED");

  // Staff withdraw flow on a fresh draft
  const { body: qDraft2 } = await admin.fetch(
    `/staff/admin/inquiries/${inq.id}/quotes`,
    {
      currency: "USD",
      locale: "zh-CN",
      line_items: [
        {
          code: "HOODIE_80_REV",
          service_type: "inspection",
          label_en: "Hoodie Inspection Rev",
          label_zh: "卫衣检验修订",
          quantity: 80,
          unit_cents: 1750,
          amount_cents: 140000,
          is_manual_override: false,
        },
      ],
      scope_summary_en: "Revised scope.",
      scope_summary_zh: "修订范围。",
      valid_until: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    },
    "POST",
    201,
  );
  const { body: withdrawn } = await admin.fetch(
    `/staff/admin/manual-quotes/${qDraft2.quote.id}/withdraw`,
    { expected_revision: qDraft2.quote.revision, reason: "Customer requested revised garment count" },
    "POST",
    200,
  );
  assert.equal(withdrawn.quote.status, "withdrawn");

  // robots.txt disallows /quotes/manual/
  const robotsCfg = robots();
  const rules = Array.isArray(robotsCfg.rules) ? robotsCfg.rules : [robotsCfg.rules];
  const disallowed = rules.flatMap((r) => (Array.isArray(r.disallow) ? r.disallow : r.disallow ? [r.disallow] : []));
  assert(disallowed.includes("/quotes/manual/"), "robots.txt must disallow /quotes/manual/");
  assert(disallowed.includes("/zh/quotes/manual/"), "robots.txt must disallow /zh/quotes/manual/");
});


test("4. Staff quote MFA and session deadlines advance after a transaction starts", async () => {
  const db = await pool.connect();
  try {
    await db.query("begin");
    const rows = await db.query<{id:string}>(
      "select u.id from users u join staff_roles r on r.user_id=u.id where u.status='active' and r.role='reviewer' order by u.id limit 1",
    );
    const actor = {id: rows.rows[0]!.id, org: null, kind: "staff" as const, roles: ["reviewer"]};
    const token = await issueStaffSession(db, actor.id, "staff", true);
    const sessionHash = sha256(token);

    // Mark this isolated session barely fresh as of BEGIN but expired as of a
    // subsequent real statement. The legacy default intentionally stays put.
    await db.query(
      `update sessions set expires_at=transaction_timestamp()+interval '1 hour',
         mfa_at=transaction_timestamp()-interval '15 minutes'+interval '1 millisecond'
       where token_hash=$1`, [sessionHash],
    );
    await db.query("select pg_sleep(0.02)");
    await requireStaffMfa(db, actor, sessionHash, 15);
    await assert.rejects(requireStaffMfa(db, actor, sessionHash, 15, "statement"), {code:"STAFF_REAUTH_REQUIRED"});

    // Repeat for the session deadline while the second factor itself is fresh.
    await db.query(
      `update sessions set expires_at=transaction_timestamp()+interval '1 millisecond',
         mfa_at=transaction_timestamp()
       where token_hash=$1`, [sessionHash],
    );
    await requireStaffMfa(db, actor, sessionHash, 15);
    await assert.rejects(requireStaffMfa(db, actor, sessionHash, 15, "statement"), {code:"STAFF_REAUTH_REQUIRED"});
  } finally {
    await db.query("rollback");
    db.release();
  }
});

test("QC-AUD-001: quote editor carries each requested product, and consent follows the verified preview only", () => {
  const groups = [
    { group_id: "upper", service_type: "inspection" as const, product_type_code: "hoodie", base_qty: 2 },
    { group_id: "lower", service_type: "inspection" as const, product_type_code: "sweatpants", base_qty: 3 },
  ];
  const catalog = [
    { code: "sweatpants", name_en: "Joggers", name_zh: "运动裤" },
    { code: "hoodie", name_en: "Hoodie", name_zh: "卫衣" },
  ];
  const lines = inquiryQuoteGroups(groups);
  assert.equal(draftQuoteItems(lines, groups, catalog), null, "No assumed unit price");
  lines[0].unit = "800";
  lines[1].unit = "1500";
  const items = draftQuoteItems(lines, groups, catalog);
  assert.deepEqual(items?.map(item => [item.group_id, item.product_type_code, item.label_zh, item.amount_cents]),
    [["upper", "hoodie", "卫衣", 1600], ["lower", "sweatpants", "运动裤", 4500]]);
  assert.equal(draftQuoteItems(lines, groups, catalog.slice(1)), null);
  assert.equal(draftQuoteItems(lines.slice(1), groups, catalog), null);
  assert.equal(draftQuoteItems([...lines].reverse(), groups, catalog), null);
  const blank = inquiryQuoteGroups([]);
  blank[0].unit = "800";
  assert.equal(draftQuoteItems(blank, [], catalog), null, "Catalog order must never choose a default");
  blank[0].product = "hoodie";
  assert.equal(draftQuoteItems(blank, [], catalog)?.[0].product_type_code, "hoodie");
  const quote = { id: randomUUID(), quote_no: "MQ-01", version: 2, snapshot_hash: sha256("issued"), can_accept: true };
  const token = "a".repeat(40), query = "/me/manual-quotes/preview?token=" + token;
  const terms = {primaryTermsId: randomUUID(), termsVersionIds: [randomUUID(), randomUUID()]};
  terms.termsVersionIds.push(terms.primaryTermsId);
  const pinned = {terms_version_id:terms.primaryTermsId, terms_version_ids:[...terms.termsVersionIds].sort()};
  const original = verifiedQuoteSelection(query, quote, terms)!;
  assert.deepEqual(original.payload, { token, expected_version: 2, ...pinned });
  const next = verifiedQuoteSelection("/me/manual-quotes/preview?token=" + "b".repeat(40), quote, terms)!;
  assert.notEqual(next.identity, original.identity);
  assert.equal(original.payload.token, token, "A new token is not accepted on behalf of the last preview");
  assert.notEqual(verifiedQuoteSelection(query, { ...quote, version: 3 }, terms)!.identity, original.identity);
  assert.notEqual(verifiedQuoteSelection(query, { ...quote, snapshot_hash: sha256("changed") }, terms)!.identity, original.identity);
  const changed = { ...terms, termsVersionIds:[randomUUID(), ...terms.termsVersionIds.slice(1)] };
  assert.notEqual(verifiedQuoteSelection(query, quote, changed)!.identity, original.identity, "A changed non-primary policy also requires review");
  assert.notEqual(verifiedQuoteSelection(query, quote, { ...terms, primaryTermsId:terms.termsVersionIds[0] })!.identity, original.identity);
  assert.equal(verifiedQuoteSelection(query, quote, { ...terms, termsVersionIds:[...terms.termsVersionIds].reverse() })!.identity, original.identity);
  assert.equal(verifiedQuoteSelection(query, quote, { ...terms, termsVersionIds:[] }), null);
  assert.equal(verifiedQuoteSelection(query, quote), null);
  assert.equal(verifiedQuoteSelection(query, { ...quote, can_accept: false }, terms), null);
  assert.equal(verifiedQuoteSelection("/me/manual-quotes/" + randomUUID(), quote, terms), null);
  assert.deepEqual(verifiedQuoteSelection("/me/manual-quotes/" + quote.id, quote, terms)!.payload,
    { quote_id: quote.id, expected_version: 2, ...pinned });
});

test("QC-AUD-001: approval, customer and guest display the same explicit service even for identical products and quantities", () => {
  const groups = (["inspection", "compare"] as const).map((service_type, i) =>
    ({ group_id:"g" + i, service_type, product_type_code:"hoodie", base_qty:2 }));
  const draft = inquiryQuoteGroups(groups);
  for (const line of draft) line.unit = "800";
  const lines = draftQuoteItems(draft, groups, [{ code:"hoodie", name_en:"Hoodie", name_zh:"卫衣" }])!;
  assert.deepEqual(lines.map(l => [l.service_type,l.quantity,l.amount_cents,l.label_en]),
    [["inspection",2,1600,"Hoodie"],["compare",2,1600,"Hoodie"]]);
  const en = "Check the seam finish.", zh = "核对缝线做工。";
  for (const days of ["", "0", "-1", "1.5", "121"]) assert.equal(draftQuoteScope(days, en, zh), null);
  assert.equal(draftQuoteScope("7", "", zh), null);
  assert.equal(draftQuoteScope("7", en, ""), null);
  const scope = draftQuoteScope("7", en, zh)!;
  assert.deepEqual(scope, { turnaround_business_days:7, scope_summary_en:en, scope_summary_zh:zh });
  const quote = {quote_no:"Q-SERVICES", ...scope, line_items:lines, currency:"USD", total_cents:3200,
    subtotal_cents:3200, discount_cents:0, valid_until:null, executable_capabilities:[],
    exclusions_en:"", exclusions_zh:"", terms_conditions_en:"Seven days <after check-in>",
    terms_conditions_zh:"入仓后 <七个工作日>"};
  for (const locale of ["en-US", "zh-CN"] as const) {
    const isZh = locale === "zh-CN";
    const admin = renderToStaticMarkup(createElement(LocaleContext.Provider, {
      value:{locale, saving:false, switchLocale:async () => {}},
    }, createElement(ReadOnlyQuoteTerms, {quote})));
    const customer = renderToStaticMarkup(createElement(CustomerQuoteScope, {quote, zh:isZh}));
    const guest = renderToStaticMarkup(createElement("table", null,
      createElement(PublicQuoteRows, {lines, currency:quote.currency, isZh})));
    for (const html of [admin, customer, guest]) {
      assert.match(html, isZh ? /逐件质检.*横向对比/s : /Item inspection.*Side-by-side comparison/s);
      assert.doesNotMatch(html, /5[- ]point|5\s*点|flat.measurement|平铺尺寸/i);
    }
    assert(customer.includes(isZh ? "入仓后 &lt;七个工作日&gt;" : "Seven days &lt;after check-in&gt;"));
    assert.equal(manualQuoteServiceLabel(undefined, isZh), isZh ? "服务类型待核实" : "Service not verified");
    assert.match(quoteTurnaround(null, isZh, true), isZh ? /补正并重新报价.*接受前/ : /reissue.*before accepting/);
    assert.doesNotMatch(quoteTurnaround(null, isZh, false), /reissue|重新报价/);
  }
});
