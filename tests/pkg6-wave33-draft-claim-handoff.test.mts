import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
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
process.env.NODE_ENV = "test";
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool } = await import("../packages/db");
const { customerDestination } = await import("../packages/core/portal-routes");
const { resetPublicEstimateRateLimiter } = await import("../packages/core/public-estimator");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class Client {
  jar = new Map<string, string>();
  lastSetCookies: string[] = [];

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
        ...(method === "GET" || !csrf ? {} : { "x-csrf-token": csrf }),
        ...(method === "GET" ? {} : { "idempotency-key": key }),
        origin: appOrigin,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, path.split("?")[0]);
    this.lastSetCookies = res.headers.getSetCookie();
    for (const h of this.lastSetCookies) {
      const [kv] = h.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${path} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: parsed, headers: res.headers, setCookies: this.lastSetCookies };
  }

  async rawGet(path: string, expected = 303) {
    const req = new Request(`${appOrigin}/api/v1${path}`, {
      method: "GET",
      headers: {
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        origin: appOrigin,
      },
    });
    const res = await handle(req, path.split("?")[0]);
    assert.equal(res.status, expected, `GET ${path} expected ${expected} got ${res.status}`);
    return res;
  }

  async loginWithMfa(email: string, freshMfa = true) {
    const { body: otp } = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const { body: out } = await this.fetch(
      "/auth/otp/verify",
      { challenge_id: otp.challenge_id, code: otp.demo_code },
      "POST",
      200,
    );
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

async function registerCustomerViaOnboarding(client: Client, email: string, termsIds: string[]) {
  const { body: otp } = await client.fetch("/auth/otp/request", { email }, "POST", 202);
  const { body: verified } = await client.fetch(
    "/auth/otp/verify",
    { challenge_id: otp.challenge_id, code: otp.demo_code },
    "POST",
    200,
  );
  assert.equal(verified.state, "onboarding");
  const { body: completed } = await client.fetch(
    "/auth/registration/complete",
    { terms_version_ids: termsIds },
    "POST",
    200,
  );
  return completed;
}

let tShirtId: string;
let pricingBookId: string;
let measurementCapId: string;
let termsIds: string[];
let adminClient: Client;
let reviewerClient: Client;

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

  adminClient = new Client();
  await adminClient.loginWithMfa("admin@qcw.test", true);
  await adminClient.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await adminClient.fetch(
    "/staff/admin/capabilities",
    { code: "measurement_tool", method: "calibrated_tape_ruler" },
    "POST",
    200,
  );
  measurementCapId = capTool.body.id;

  const capScale = await adminClient.fetch(
    "/staff/admin/capabilities",
    { code: "calibrated_scale", method: "calibrated_digital_scale" },
    "POST",
    200,
  );

  reviewerClient = new Client();
  await reviewerClient.loginWithMfa("reviewer@qcw.test", true);
  await reviewerClient.fetch(`/staff/admin/capabilities/${measurementCapId}/approve`, {}, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/capabilities/${capScale.body.id}/approve`, {}, "POST", 200);

  for (const module of ["M03"]) {
    const { body: checks } = await adminClient.fetch(`/staff/admin/knowledge/entities/check_item?module_code=${module}`);
    await reviewerClient.fetch("/staff/admin/knowledge/entities/check_item/batch-publish", {
      ids: checks.items.map((item: { id: string }) => item.id), note: "Isolated visual check procedures",
    }, "POST", 200);
  }

  const { body: modList } = await adminClient.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerClient.fetch(
    "/staff/admin/knowledge/entities/inspection_module/batch-publish",
    {
      ids: modList.items.map((m: { id: string }) => m.id),
      public_sellable: true,
      note: "Publish modules for Wave 33",
    },
    "POST",
    200,
  );

  const { body: mtList } = await adminClient.fetch("/staff/admin/measurement-templates");
  await reviewerClient.fetch(
    "/staff/admin/measurement-templates/batch-publish",
    {
      ids: (mtList.templates ?? []).map((t: { id: string }) => t.id),
      note: "Publish measurement templates for Wave 33",
    },
    "POST",
    200,
  );

  const { body: ptList } = await adminClient.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items
    .filter((p: { category_slug: string }) => p.category_slug === "apparel")
    .map((p: { id: string }) => p.id);
  await reviewerClient.fetch(
    "/staff/admin/knowledge/entities/product_type/batch-publish",
    {
      ids: apparelPts,
      public_sellable: true,
      note: "Publish apparel product types for Wave 33",
    },
    "POST",
    200,
  );

  const { body: booksRes } = await adminClient.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected apparel_modular_usd pricing book");
  pricingBookId = book.id;
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "wave33 seed" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "wave33 publish" }, "POST", 200);

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;

  const { body: termsRes } = await adminClient.fetch("/public/terms");
  termsIds = (termsRes.terms as Array<{ id: string; kind: string }>)
    .filter((t) => t.kind === "terms" || t.kind === "privacy")
    .map((t) => t.id);
  assert.equal(termsIds.length, 2);
});

after(async () => {
  await pool.end();
});

test("TASK-201B (1/4) PUB-05: 50-pc multi-group estimate -> zh-CN registration & onboarding -> zero-profile claim_new, exact price parity & immutable claim audit", async () => {
  resetPublicEstimateRateLimiter();
  const visitor = new Client();

  const estimateInput = {
    mode: "advanced",
    locale: "zh-CN",
    source_route: "/zh/pricing",
    service_groups: [
      {
        group_id: "g_50pc_tshirt",
        service_type: "inspection",
        product_type_code: "t_shirt",
        base_qty: 50,
        preset: "custom",
        modules: [
          {
            module_code: "M02",
            option_code: "points_3",
            coverage_mode: "percentage",
            coverage_pct: 20, // 20% of 50 = 10 items
          },
          {
            module_code: "M03",
            option_code: "standard",
            coverage_mode: "exact_count",
            coverage_qty: 5,
          },
        ],
        has_existing_golden_sample: false,
        golden_reference_count: 1,
        archive_new_golden_samples: 0,
        customer_authorized_destructive: false,
      },
      {
        group_id: "g_compare_3",
        service_type: "compare",
        product_type_code: "shirt_blouse",
        base_qty: 3,
        preset: "basic",
        modules: [],
        has_existing_golden_sample: false,
        golden_reference_count: 1,
        archive_new_golden_samples: 0,
        customer_authorized_destructive: false,
      },
    ],
    promo_codes: [],
  };

  const { body: estRes } = await visitor.fetch("/public/estimate", estimateInput, "POST", 200);
  assert.equal(estRes.total_base_qty, 53);

  const createdDraft = await visitor.fetch("/public/estimate-drafts", estimateInput, "POST", 201);
  assert.equal(createdDraft.headers.get("cache-control"), "private, no-store");
  assert.equal(createdDraft.headers.get("referrer-policy"), "no-referrer");
  assert.equal(createdDraft.body.locale, "zh-CN");
  assert.equal(createdDraft.body.estimate.total_cents, estRes.total_cents);
  assert(visitor.jar.get("qcw_browser"), "qcw_browser binding cookie must be issued");
  assert.equal(visitor.jar.get("qcw_locale"), "zh-CN", "qcw_locale cookie must preserve zh-CN");

  const draftToken = createdDraft.body.draft_token as string;
  const draftId = createdDraft.body.draft_id as string;

  // Visitor signs up via Email OTP + onboarding keeping qcw_browser & qcw_locale
  const newEmail = `w33-new-${randomUUID().slice(0, 8)}@qcw.test`;
  const regProfile = await registerCustomerViaOnboarding(visitor, newEmail, termsIds);
  assert(regProfile.receiving_code, "Permanent receiving code must be issued on onboarding");

  // Verify account UI/notification locale preserved zh-CN while report locale remained independent (not forced to zh-CN)
  const localePrefs = await visitor.fetch("/me/locale-preferences", undefined, "GET", 200);
  assert.equal(localePrefs.body.account_saved.ui_locale, "zh-CN");
  assert.equal(localePrefs.body.account_saved.notification_locale, "zh-CN");
  assert.equal(localePrefs.body.account_saved.report_locale, null);
  assert.equal(localePrefs.body.report_locale, "en-US");

  // Preview claim is strictly read-only
  const preview = await visitor.fetch("/me/draft-claims/preview", { draft_token: draftToken }, "POST", 200);
  assert.equal(preview.body.claim_state, "ready");
  assert.equal(preview.body.preserved_locale, "zh-CN");
  assert.equal(preview.body.existing_cart, null);
  assert.equal(preview.body.evaluation.price_changed, false);
  assert.equal(preview.body.evaluation.current_total_cents, estRes.total_cents);
  const claimsBefore = await visitor.fetch("/me/draft-claims", undefined, "GET", 200);
  assert.equal(claimsBefore.body.claims.length, 0);

  // Execute claim_new
  const claimed = await visitor.fetch(
    "/me/draft-claims",
    { draft_token: draftToken, strategy: "claim_new", expected_draft_revision: 1 },
    "POST",
    201,
  );
  assert.equal(claimed.body.handoff_mode, "cart");
  assert.equal(claimed.body.preserved_locale, "zh-CN");
  assert.equal(claimed.body.reprice_summary.total_cents, estRes.total_cents);
  assert.equal(claimed.body.reprice_summary.total_purchased_base_qty, 53);
  assert.equal(claimed.body.bundle.cart.source_estimate_draft_id, draftId);
  assert.equal(claimed.body.bundle.cart.ui_locale_at_creation, "zh-CN");

  const restoredG1 = claimed.body.bundle.service_groups.find((g: { catalog_code: string }) => g.catalog_code === "t_shirt");
  assert(restoredG1, "50-pc t_shirt group must be restored");
  assert.equal(restoredG1.purchased_base_inspection_qty, 50);
  assert.equal(restoredG1.expected_inbound_qty, 50);
  assert.equal(restoredG1.optional_sku_ref, null, "No forced SKU required");
  assert.equal(restoredG1.optional_po_ref, null, "No forced PO required");
  const m02Cov = restoredG1.module_coverages.find((c: { module_code: string }) => c.module_code === "M02");
  const m03Cov = restoredG1.module_coverages.find((c: { module_code: string }) => c.module_code === "M03");
  assert.equal(m02Cov.coverage_qty, 10, "20% of 50 pcs must persist exact rounded coverage 10");
  assert.equal(m03Cov.coverage_qty, 5);

  const claimsAfter = await visitor.fetch("/me/draft-claims", undefined, "GET", 200);
  assert.equal(claimsAfter.body.claims.length, 1);
  assert.equal(claimsAfter.body.claims[0].draft_id, draftId);

  // DB immutability trigger rejects UPDATE and DELETE on anonymous_draft_claims
  await assert.rejects(
    pool.query("UPDATE anonymous_draft_claims SET strategy = 'replace' WHERE id = $1", [claimsAfter.body.claims[0].id]),
    /immutable|append-only/i,
  );
  await assert.rejects(
    pool.query("DELETE FROM anonymous_draft_claims WHERE id = $1", [claimsAfter.body.claims[0].id]),
    /immutable/i,
  );
});

test("TASK-201B (2/4): Existing cart conflicts (merge/replace/keep_separate), /cart?cart_id= isolation & OAuth/open-redirect hardening", async (t) => {
  // Open-redirect, credential URL & forged money/token query param defense
  assert.equal(customerDestination("/cart?claim_draft=1"), "/cart?claim_draft=1");
  const validCartIdUrl = `/cart?cart_id=${randomUUID()}`;
  assert.equal(customerDestination(validCartIdUrl), validCartIdUrl);
  for (const badNext of [
    "//evil.example/cart",
    "https://evil.example/cart",
    "/\\evil.example/cart",
    "https://user:pass@localhost:3000/cart",
    "/cart?total_cents=1",
    "/cart?price=0",
    "/cart?draft_token=secretvalue",
    "/cart?draftToken=secretvalue",
    "/cart?email=victim@example.com",
    "/cart?email_address=victim@example.com",
    "/cart?phone_number=13800138000",
    "/cart?goldenSampleId=1",
    "/cart?orgId=2",
    "/cart?amount=10",
    "/pricing",
    "/admin",
  ]) {
    assert.equal(customerDestination(badNext), null, `Must reject unsafe/forged destination: ${badNext}`);
  }

  // OAuth PKCE start preserves safe /cart?claim_draft=1 next target while blocking external redirect
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      issuer: "https://accounts.google.com",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      token_endpoint: "https://accounts.google.com/token",
      response_types_supported: ["code"],
    }),
  );
  const prevCid = process.env.GOOGLE_CLIENT_ID;
  const prevSec = process.env.GOOGLE_CLIENT_SECRET;
  const prevCb = process.env.GOOGLE_CALLBACK_URL;
  process.env.GOOGLE_CLIENT_ID = "google-fixture";
  process.env.GOOGLE_CLIENT_SECRET = "google-secret-fixture";
  process.env.GOOGLE_CALLBACK_URL = `${appOrigin}/api/v1/auth/google/callback`;
  try {
    const oauthClient = new Client();
    const startOk = await oauthClient.rawGet("/auth/google/start?next=%2Fcart%3Fclaim_draft%3D1", 303);
    assert(startOk.headers.get("location")?.includes("accounts.google.com"));
  } finally {
    process.env.GOOGLE_CLIENT_ID = prevCid;
    process.env.GOOGLE_CLIENT_SECRET = prevSec;
    process.env.GOOGLE_CALLBACK_URL = prevCb;
  }

  // Create Customer with an existing non-empty cart (Cart 0: 4 × t_shirt)
  const existingUser = new Client();
  const existingEmail = `w33-existing-${randomUUID().slice(0, 8)}@qcw.test`;
  await registerCustomerViaOnboarding(existingUser, existingEmail, termsIds);

  const c0 = await existingUser.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cart0Id = c0.body.cart.id as string;
  await existingUser.fetch(
    `/me/commerce/carts/${cart0Id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 4,
      purchased_base_inspection_qty: 4,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );

  async function saveQuickDraftForSameBrowser(qty: number) {
    const res = await existingUser.fetch(
      "/public/estimate-drafts",
      {
        mode: "quick",
        locale: "en-US",
        source_route: "/pricing",
        service_groups: [
          {
            group_id: `g_${qty}`,
            service_type: "inspection",
            product_type_code: "t_shirt",
            base_qty: qty,
            preset: "basic",
            modules: [],
          },
        ],
      },
      "POST",
      201,
    );
    return res.body.draft_token as string;
  }

  // Conflict blocks blind claim_new
  const draftMergeToken = await saveQuickDraftForSameBrowser(6);
  const prev1 = await existingUser.fetch("/me/draft-claims/preview", { draft_token: draftMergeToken }, "POST", 200);
  assert.equal(prev1.body.existing_cart.cart_id, cart0Id);
  assert.deepEqual(prev1.body.allowed_strategies, ["merge", "replace", "keep_separate"]);
  const blocked = await existingUser.fetch(
    "/me/draft-claims",
    { draft_token: draftMergeToken, strategy: "claim_new" },
    "POST",
    409,
  );
  assert.equal(blocked.body.error.code, "CART_CONFLICT_STRATEGY_REQUIRED");

  // Strategy 1: MERGE appends into Cart 0 (4 + 6 = 10 items, 2 service groups)
  const merged = await existingUser.fetch(
    "/me/draft-claims",
    {
      draft_token: draftMergeToken,
      strategy: "merge",
      expected_existing_cart_id: cart0Id,
      expected_existing_cart_revision: prev1.body.existing_cart.revision,
    },
    "POST",
    201,
  );
  assert.equal(merged.body.target_cart_id, cart0Id);
  assert.equal(merged.body.bundle.service_groups.length, 2);
  assert.equal(merged.body.reprice_summary.total_purchased_base_qty, 10);

  // Strategy 2: KEEP_SEPARATE keeps Cart 0 'draft' and creates Cart 1 'draft'
  const draftSepToken = await saveQuickDraftForSameBrowser(8);
  const kept = await existingUser.fetch(
    "/me/draft-claims",
    { draft_token: draftSepToken, strategy: "keep_separate" },
    "POST",
    201,
  );
  const cart1Id = kept.body.target_cart_id as string;
  assert.notEqual(cart1Id, cart0Id);
  const listAfterSep = await existingUser.fetch("/me/commerce/carts", undefined, "GET", 200);
  assert(listAfterSep.body.carts.some((c: { id: string; status: string }) => c.id === cart0Id && c.status === "draft"));
  assert(listAfterSep.body.carts.some((c: { id: string; status: string }) => c.id === cart1Id && c.status === "draft"));
  const readCart0 = await existingUser.fetch(`/cart?cart_id=${cart0Id}`, undefined, "GET", 200);
  assert.equal(readCart0.body.cart.id, cart0Id);

  // Cross-tenant GET /cart?cart_id= fails with 404
  const outsider = new Client();
  await registerCustomerViaOnboarding(outsider, `w33-out-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  await outsider.fetch(`/cart?cart_id=${cart0Id}`, undefined, "GET", 404);

  // Strategy 3: REPLACE archives existing active cart as 'abandoned' and creates Cart 2
  const draftRepToken = await saveQuickDraftForSameBrowser(12);
  const replaced = await existingUser.fetch(
    "/me/draft-claims",
    { draft_token: draftRepToken, strategy: "replace" },
    "POST",
    201,
  );
  const cart2Id = replaced.body.target_cart_id as string;
  assert.notEqual(cart2Id, cart1Id);
  assert.equal(replaced.body.claim.previous_cart_id, cart1Id);
  const prevRow = (await pool.query<{ status: string }>(`SELECT status FROM commerce_carts WHERE id = $1`, [cart1Id])).rows[0]!;
  assert.equal(prevRow.status, "abandoned");
});

test("TASK-201B (3/4) PUB-06: Multi-tab concurrent claim race, cross-account 403 isolation, logout browser clear, expired confirm & revoked 410", async () => {
  // Cross-browser replay blocked (different qcw_browser)
  const browserA = new Client();
  const payload = {
    mode: "quick",
    locale: "en-US",
    source_route: "/pricing",
    service_groups: [{ group_id: "g1", service_type: "inspection", product_type_code: "t_shirt", base_qty: 7, preset: "basic", modules: [] }],
  };
  const d1 = await browserA.fetch("/public/estimate-drafts", payload, "POST", 201);
  const token1 = d1.body.draft_token as string;
  const draftId1 = d1.body.draft_id as string;

  const userOtherBrowser = new Client();
  await registerCustomerViaOnboarding(userOtherBrowser, `w33-ob-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  await userOtherBrowser.fetch("/me/draft-claims/preview", { draft_token: token1 }, "POST", 404);

  // Multi-tab concurrency: Account A fires two concurrent POST /me/draft-claims with DIFFERENT Idempotency-Keys!
  const emailA = `w33-tab-${randomUUID().slice(0, 8)}@qcw.test`;
  await registerCustomerViaOnboarding(browserA, emailA, termsIds);

  const csrfToken = browserA.jar.get("qcw_csrf")!;
  const cookieHeader = [...browserA.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const fireTabClaim = async () => {
    const req = new Request(`${appOrigin}/api/v1/me/draft-claims`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
        "idempotency-key": randomUUID(),
        origin: appOrigin,
      },
      body: JSON.stringify({ draft_token: token1, strategy: "claim_new" }),
    });
    const res = await handle(req, "/me/draft-claims");
    return { status: res.status, body: await res.json() };
  };

  const [tab1, tab2] = await Promise.all([fireTabClaim(), fireTabClaim()]);
  const statuses = [tab1.status, tab2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 201], "One concurrent tab creates claim (201) and the other replays cleanly (200)");
  assert.equal(tab1.body.target_cart_id, tab2.body.target_cart_id);
  const claimRowsCount = Number((await pool.query<{ c: string }>(`SELECT count(*)::text c FROM anonymous_draft_claims WHERE draft_id = $1`, [draftId1])).rows[0]!.c);
  assert.equal(claimRowsCount, 1, "Exact 1 immutable claim record despite multi-tab concurrency");

  // Account B on the SAME browser (or knowing token1) gets 403 DRAFT_CLAIMED_BY_OTHER_ACCOUNT
  const sameBrowserOtherCookie = new Client();
  sameBrowserOtherCookie.jar.set("qcw_browser", browserA.jar.get("qcw_browser")!);
  await registerCustomerViaOnboarding(sameBrowserOtherCookie, `w33-acctb-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  const crossAcctPrev = await sameBrowserOtherCookie.fetch("/me/draft-claims/preview", { draft_token: token1 }, "POST", 403);
  assert.equal(crossAcctPrev.body.error.code, "DRAFT_CLAIMED_BY_OTHER_ACCOUNT");
  const crossAcctClaim = await sameBrowserOtherCookie.fetch("/me/draft-claims", { draft_token: token1, strategy: "claim_new" }, "POST", 403);
  assert.equal(crossAcctClaim.body.error.code, "DRAFT_CLAIMED_BY_OTHER_ACCOUNT");

  // Logout clears qcw_browser cookie on shared browser so next login cannot hijack unclaimed draft
  const sharedUser = new Client();
  const unclaimedOnShared = await sharedUser.fetch("/public/estimate-drafts", payload, "POST", 201);
  await registerCustomerViaOnboarding(sharedUser, `w33-logout-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  const logoutRes = await sharedUser.fetch("/auth/logout", {}, "POST", 200);
  assert(
    logoutRes.setCookies.some((c) => c.startsWith("qcw_browser=;") && c.includes("Max-Age=0")),
    "POST /auth/logout must clear qcw_browser cookie",
  );
  assert.equal(sharedUser.jar.get("qcw_browser"), undefined);
  await registerCustomerViaOnboarding(sharedUser, `w33-nextuser-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  await sharedUser.fetch("/me/draft-claims/preview", { draft_token: unclaimedOnShared.body.draft_token }, "POST", 404);

  // Expired draft recovery requires explicit confirmation, then restores live cart
  const expClient = new Client();
  const expCreated = await expClient.fetch("/public/estimate-drafts", payload, "POST", 201);
  await pool.query("UPDATE anonymous_estimate_drafts SET expires_at = now() - interval '2 hours' WHERE id = $1", [expCreated.body.draft_id]);
  await registerCustomerViaOnboarding(expClient, `w33-exp-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);

  const expPrev = await expClient.fetch("/me/draft-claims/preview", { draft_token: expCreated.body.draft_token }, "POST", 200);
  assert.equal(expPrev.body.claim_state, "expired_recoverable");
  assert.equal(expPrev.body.is_expired, true);
  assert.equal(expPrev.body.requires_expiry_confirmation, true);

  const expUnconfirmed = await expClient.fetch(
    "/me/draft-claims",
    { draft_token: expCreated.body.draft_token, strategy: "claim_new", acknowledge_expired_restore: false },
    "POST",
    409,
  );
  assert.equal(expUnconfirmed.body.error.code, "DRAFT_EXPIRED_CONFIRMATION_REQUIRED");

  const expRestored = await expClient.fetch(
    "/me/draft-claims",
    { draft_token: expCreated.body.draft_token, strategy: "claim_new", acknowledge_expired_restore: true },
    "POST",
    201,
  );
  assert.equal(expRestored.body.reprice_summary.total_purchased_base_qty, 7);

  // Revoked draft fails with 410 DRAFT_REVOKED
  const revClient = new Client();
  const revCreated = await revClient.fetch("/public/estimate-drafts", payload, "POST", 201);
  await revClient.fetch(`/public/estimate-drafts/${revCreated.body.draft_token}`, undefined, "DELETE", 200);
  await registerCustomerViaOnboarding(revClient, `w33-rev-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  const revPrev = await revClient.fetch("/me/draft-claims/preview", { draft_token: revCreated.body.draft_token }, "POST", 410);
  assert.equal(revPrev.body.error.code, "DRAFT_REVOKED");
});

test("PAGE-W13: signed Google and Microsoft callback fixtures return to the same bilingual estimate without auto-claim", async t => {
  resetPublicEstimateRateLimiter();
  const {generateKeyPairSync, sign} = await import("node:crypto");
  const {transaction} = await import("../packages/db");
  const {attachExternalIdentity} = await import("../packages/core/auth");
  const {privateKey,publicKey} = generateKeyPairSync("rsa",{modulusLength:2048});
  const kid = "estimate-fixture";
  const google = "https://accounts.google.com";
  const microsoft = "https://login.microsoftonline.com";
  const tenant = "9188040d-6c67-4c5b-b112-36a304b66dad";
  const microsoftIssuer = microsoft + "/" + tenant + "/v2.0";
  const tokens = new Map<string,string>();
  t.mock.method(globalThis, "fetch", async (input:RequestInfo|URL, init?:RequestInit) => {
    const url = new URL(String(input));
    assert([google,microsoft].includes(url.origin), "Only the two local identity fixtures are allowed");
    if (url.pathname.endsWith("/.well-known/openid-configuration")) return Response.json({
      issuer: url.origin === google ? google : microsoftIssuer,
      authorization_endpoint: url.origin + (url.origin === google ? "/o/oauth2/v2/auth" : "/consumers/oauth2/v2.0/authorize"),
      token_endpoint: url.origin + "/token", jwks_uri: url.origin + "/keys", id_token_signing_alg_values_supported:["RS256"],
    });
    if (url.pathname === "/keys") return Response.json({keys:[{...publicKey.export({format:"jwk"}),kid,alg:"RS256",use:"sig"}]});
    assert.equal(url.pathname, "/token");
    const code = new URLSearchParams(String(init?.body)).get("code")!;
    const id_token = tokens.get(code);
    assert(id_token);
    tokens.delete(code);
    return Response.json({access_token:"fixture-only",token_type:"Bearer",id_token});
  });

  for (const provider of ["google","microsoft"] as const) {
    const env = provider.toUpperCase();
    const clientId = provider + "-fixture";
    for (const [key,value] of Object.entries({
      [env+"_CLIENT_ID"]: clientId, [env+"_CLIENT_SECRET"]:"local-fixture-only",
      [env+"_CALLBACK_URL"]:appOrigin + "/api/v1/auth/" + provider + "/callback",
    })) {
      const original = process.env[key];
      t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
      process.env[key] = value;
    }
    const email = "w13-" + randomUUID() + "@qcw.test";
    const account = new Client();
    const profile = await registerCustomerViaOnboarding(account,email,termsIds);
    const subject = randomUUID();
    const issuer = provider === "google" ? google : microsoftIssuer;
    await transaction(db => attachExternalIdentity(db,profile.user_id,{provider,issuer,subject,email}));
    const guest = new Client();
    const input = {
      mode:"advanced",locale:"en-US",source_route:"/pricing",
      service_groups: [
        {group_id:"inspection",service_type:"inspection",product_type_code:"t_shirt",base_qty:50,preset:"custom",
          modules:[{module_code:"M02",option_code:"points_3",coverage_mode:"percentage",coverage_pct:20}]},
        {group_id:"compare",service_type:"compare",product_type_code:"shirt_blouse",base_qty:3,preset:"basic"},
      ],
    };
    const {body:draft} = await guest.fetch("/public/estimate-drafts",input,"POST",201);
    const token = draft.draft_token;
    const browser = guest.jar.get("qcw_browser");
    const {body:updated} = await guest.fetch("/public/estimate-drafts/" + token, {
      ...input,locale:"zh-CN",source_route:"/zh/pricing",
    },"PUT");
    assert.equal(updated.estimate.total_cents, draft.estimate.total_cents);
    assert.equal(updated.revision,2);
    assert.equal(guest.jar.get("qcw_locale"), "zh-CN");
    const entry = "/auth/" + provider;
    const destination = "/cart?claim_draft=1";
    const begin = async () => {
      const {headers} = await guest.fetch(entry+"/start?next="+encodeURIComponent(destination),undefined,"GET",303);
      const redirect = new URL(headers.get("location")!);
      assert.equal(redirect.origin,provider === "google" ? google : microsoft);
      assert(!redirect.href.includes(token));
      return redirect;
    };
    const cancelled = await begin();
    const stop = await guest.fetch(entry+"/callback?"+new URLSearchParams({
      error:"access_denied",state:cancelled.searchParams.get("state")!,
    }),undefined,"GET",303);
    assert.equal(new URL(stop.headers.get("location")!,appOrigin).searchParams.get("next"),destination);
    assert.equal((await guest.fetch("/public/estimate-drafts/"+token)).body.revision,2);

    const auth = await begin();
    const encode = (payload:object) => Buffer.from(JSON.stringify(payload)).toString("base64url");
    const now = Math.floor(Date.now()/1000);
    const signed = encode({alg:"RS256",kid}) + "." + encode({
      iss:issuer,aud:clientId,sub:subject,nonce:auth.searchParams.get("nonce"),email,iat:now,exp:now+600,
      ...(provider === "google" ? {email_verified:true} : {tid:tenant}),
    });
    const code = randomUUID();
    tokens.set(code,signed+"."+sign("sha256",Buffer.from(signed),privateKey).toString("base64url"));
    const result = await guest.fetch(entry+"/callback?"+new URLSearchParams({
      code,state:auth.searchParams.get("state")!,
    }),undefined,"GET",303);
    assert.equal(result.headers.get("location"),destination);
    assert.equal(guest.jar.get("qcw_browser"),browser);
    assert.equal(guest.jar.get("qcw_locale"),"zh-CN");
    const {body:preview} = await guest.fetch("/me/draft-claims/preview",{draft_token:token});
    assert.equal(preview.evaluation.price_changed,false);
    assert.equal(preview.preserved_locale,"zh-CN");
    assert.equal((await guest.fetch("/me/draft-claims")).body.claims.length,0);
    const {body:claimed} = await guest.fetch("/me/draft-claims",{
      draft_token:token,strategy:"claim_new",expected_draft_revision:updated.revision,
    },"POST",201);
    assert.equal(claimed.bundle.cart.source_estimate_draft_id,draft.draft_id);
    assert.equal(claimed.bundle.service_groups.length,2);
    const first = claimed.bundle.service_groups.find((g:{catalog_code:string}) => g.catalog_code === "t_shirt");
    assert.equal(first.module_coverages.find((c:{module_code:string}) => c.module_code === "M02").coverage_qty,10);
    assert.equal(claimed.reprice_summary.total_cents,draft.estimate.total_cents);
  }
});

test("TASK-201B (4/4) PUB-07, PUB-08 & 228A: Price Book v2 diff, discontinued module handling, pricing outage 503 & Golden Sample blocker", async () => {
  const clientV = new Client();
  const v1Payload = {
    mode: "advanced",
    locale: "en-US",
    source_route: "/pricing",
    service_groups: [
      {
        group_id: "g_price_mod",
        service_type: "inspection",
        product_type_code: "t_shirt",
        base_qty: 10,
        preset: "custom",
        modules: [
          { module_code: "M02", option_code: "points_3", coverage_mode: "exact_count", coverage_qty: 10 },
          { module_code: "M05", option_code: "garment_weight", coverage_mode: "exact_count", coverage_qty: 10 },
        ],
      },
    ],
  };
  const v1Draft = await clientV.fetch("/public/estimate-drafts", v1Payload, "POST", 201);
  const v1Total = v1Draft.body.estimate.total_cents as number;
  assert.equal(typeof v1Total, "number");
  await registerCustomerViaOnboarding(clientV, `w33-pub07-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);

  // Freeze an existing customer cart under Book v1 to prove historical protection
  const cHist = await clientV.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const histCartId = cHist.body.cart.id as string;
  await clientV.fetch(
    `/me/commerce/carts/${histCartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );
  const histAcks = { terms_accepted: true, scope_limitations_accepted: true, storage_policy_accepted: true, no_aql_certification_accepted: true };
  await clientV.fetch(`/me/commerce/carts/${histCartId}`, { acknowledgements: histAcks }, "PATCH", 200);
  const histCheckout = await clientV.fetch("/cart/checkout", { cart_id: histCartId, acknowledgements: histAcks, confirm_price_change: false }, "POST", 200);
  const frozenBefore = histCheckout.body.cart.frozen_quote_snapshot.total_cents;

  // Publish Book v2 with increased L1 base rate ($5 -> $7)
  const { body: bookDetailRes } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`, undefined, "GET", 200);
  const book = bookDetailRes.book;
  await adminClient.fetch(
    "/staff/admin/pricing/books",
    {
      id: pricingBookId,
      code: book.code,
      name_zh: book.name_zh,
      name_en: book.name_en,
      description_zh: book.description_zh,
      description_en: book.description_en,
      currency: book.currency,
      rounding_mode: book.rounding_mode,
      auto_volume_discount_enabled: false,
      minimum_order_cents: book.minimum_order_cents,
      order_fixed_fee_cents: book.order_fixed_fee_cents,
      max_online_quantity: book.max_online_quantity,
      max_online_total_cents: book.max_online_total_cents,
      quote_validity_hours: book.quote_validity_hours,
      complexity_rates: { ...book.complexity_rates, L1: { ...book.complexity_rates.L1, unit_cents: 700 } },
      module_rates: book.module_rates,
      service_rules: book.service_rules,
    },
    "POST",
    200,
  );
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "v2" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "publish v2" }, "POST", 200);

  // Historical frozen cart snapshot unchanged
  const histCartCheck = (await pool.query<{ frozen_quote_snapshot: { total_cents: number } }>(
    `SELECT frozen_quote_snapshot FROM commerce_carts WHERE id = $1`,
    [histCartId],
  )).rows[0]!;
  assert.equal(histCartCheck.frozen_quote_snapshot.total_cents, frozenBefore, "Published v2 book must not mutate frozen historical snapshot");

  // Preview reports price_changed=true with exact old vs new delta; claim rejects without ack, succeeds with ack
  const pV2 = await clientV.fetch("/me/draft-claims/preview", { draft_token: v1Draft.body.draft_token }, "POST", 200);
  assert.equal(pV2.body.evaluation.price_changed, true);
  assert.equal(pV2.body.evaluation.saved_total_cents, v1Total);
  assert.equal(pV2.body.evaluation.current_total_cents, v1Total + 2000, "+$2/pc across 10 items = +2000 cents");
  assert.equal(pV2.body.evaluation.delta_cents, 2000);

  const unackedV2 = await clientV.fetch(
    "/me/draft-claims",
    { draft_token: v1Draft.body.draft_token, strategy: "claim_new", acknowledge_price_change: false },
    "POST",
    409,
  );
  assert.equal(unackedV2.body.error.code, "PRICE_CHANGE_CONFIRMATION_REQUIRED");

  // Discontinue M05 and test none / manual_quote_handoff / remove_affected without auto-substitution
  await pool.query(`UPDATE inspection_modules SET status = 'retired' WHERE code = 'M05'`);
  try {
    const discPrev = await clientV.fetch("/me/draft-claims/preview", { draft_token: v1Draft.body.draft_token }, "POST", 200);
    assert.equal(discPrev.body.evaluation.has_unavailable_or_discontinued, true);
    assert(discPrev.body.evaluation.affected_lines.some((l: { module_code: string }) => l.module_code === "M05"));
    assert.equal(discPrev.body.evaluation.groups[0].claimability, "partially_available");

    const rejDisc = await clientV.fetch(
      "/me/draft-claims",
      {
        draft_token: v1Draft.body.draft_token,
        strategy: "claim_new",
        acknowledge_price_change: true,
        discontinued_action: "none",
      },
      "POST",
      409,
    );
    assert.equal(rejDisc.body.error.code, "DRAFT_ITEMS_UNAVAILABLE");

    // Manual quote handoff preserves active draft and returns inquiry route
    const handoff = await clientV.fetch(
      "/me/draft-claims",
      {
        draft_token: v1Draft.body.draft_token,
        strategy: "claim_new",
        acknowledge_price_change: true,
        discontinued_action: "manual_quote_handoff",
      },
      "POST",
      200,
    );
    assert.equal(handoff.body.handoff_mode, "manual_quote");
    assert.equal(handoff.body.draft_preserved, true);
    const stillActive = (await pool.query<{ status: string }>(`SELECT status FROM anonymous_estimate_drafts WHERE id = $1`, [v1Draft.body.draft_id])).rows[0]!;
    assert.equal(stillActive.status, "active");

    // remove_affected strips ONLY M05 and claims remaining valid base + M02 at Book v2 (no auto-substitution!)
    const partialClaim = await clientV.fetch(
      "/me/draft-claims",
      {
        draft_token: v1Draft.body.draft_token,
        strategy: "keep_separate",
        acknowledge_price_change: true,
        discontinued_action: "remove_affected",
      },
      "POST",
      201,
    );
    const modsAfter = partialClaim.body.bundle.service_groups[0].module_coverages.map((c: { module_code: string }) => c.module_code);
    assert(modsAfter.includes("M02"));
    assert(!modsAfter.includes("M05"));
  } finally {
    await pool.query(`UPDATE inspection_modules SET status = 'published' WHERE code = 'M05'`);
  }

  // PUB-08 Pricing outage: when no pricing book is active, preview returns pricing_unavailable=true (NOT $0) & claim fails 503 keeping draft intact
  const outClient = new Client();
  const outDraft = await outClient.fetch("/public/estimate-drafts", v1Payload, "POST", 201);
  await registerCustomerViaOnboarding(outClient, `w33-outage-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);

  await pool.query(`UPDATE pricing_books SET status = 'retired' WHERE id = $1`, [pricingBookId]);
  try {
    const outPrev = await outClient.fetch("/me/draft-claims/preview", { draft_token: outDraft.body.draft_token }, "POST", 200);
    assert.equal(outPrev.body.evaluation.pricing_unavailable, true);
    assert.equal(outPrev.body.evaluation.current_total_cents, null);
    const outFail = await outClient.fetch("/me/draft-claims", { draft_token: outDraft.body.draft_token, strategy: "claim_new" }, "POST", 503);
    assert.equal(outFail.body.error.code, "PRICING_UNAVAILABLE");
  } finally {
    await pool.query(`UPDATE pricing_books SET status = 'published' WHERE id = $1`, [pricingBookId]);
  }

  // TASK-228A: reference_match draft without active paid Golden Sample benchmark flags NO_CALLABLE_BENCHMARK & blocks self-serve claim
  const gsDraft = await outClient.fetch(
    "/public/estimate-drafts",
    {
      mode: "advanced",
      locale: "en-US",
      source_route: "/pricing",
      service_groups: [
        {
          group_id: "g_ref",
          service_type: "reference_match",
          product_type_code: "t_shirt",
          base_qty: 5,
          preset: "basic",
          modules: [],
          has_existing_golden_sample: false,
          golden_reference_count: 1,
        },
      ],
    },
    "POST",
    201,
  );
  const gsPrev = await outClient.fetch("/me/draft-claims/preview", { draft_token: gsDraft.body.draft_token }, "POST", 200);
  assert.equal(gsPrev.body.evaluation.has_benchmark_blocker, true);
  assert.equal(gsPrev.body.evaluation.groups[0].unavailable_reason_code, "NO_CALLABLE_BENCHMARK");
  const gsBlocked = await outClient.fetch(
    "/me/draft-claims",
    { draft_token: gsDraft.body.draft_token, strategy: "claim_new", discontinued_action: "none" },
    "POST",
    409,
  );
  assert.equal(gsBlocked.body.error.code, "DRAFT_ITEMS_UNAVAILABLE");

  // Combined max_online_quantity parity across preview + claim + repriceCommerceCart (2x200=400 > 300)
  const overDraft = await outClient.fetch(
    "/public/estimate-drafts",
    {
      mode: "advanced",
      locale: "en-US",
      source_route: "/pricing",
      service_groups: [
        { group_id: "g_over_1", service_type: "inspection", product_type_code: "t_shirt", base_qty: 200, preset: "basic", modules: [] },
        { group_id: "g_over_2", service_type: "inspection", product_type_code: "shirt_blouse", base_qty: 200, preset: "basic", modules: [] },
      ],
    },
    "POST",
    201,
  );
  assert.equal(overDraft.body.estimate.manual_quote_required, true);
  const overPrev = await outClient.fetch("/me/draft-claims/preview", { draft_token: overDraft.body.draft_token }, "POST", 200);
  assert.equal(overPrev.body.evaluation.manual_quote_required, true);
  assert.equal(overPrev.body.evaluation.current_total_cents, null);
  assert.equal(overPrev.body.evaluation.price_changed, false);
  const overClaim = await outClient.fetch(
    "/me/draft-claims",
    { draft_token: overDraft.body.draft_token, strategy: "claim_new" },
    "POST",
    201,
  );
  assert.equal(overClaim.body.reprice_summary.manual_quote_required, true);
  assert.equal(overClaim.body.reprice_summary.total_cents, null);

  // Single-group manual_quote_required draft (350 > 300 max_online_quantity) under book with order_fixed_fee_cents > 0 & minimum_order_cents > 0
  // MUST keep price_changed=false and claim cleanly without false 409 PRICE_CHANGE_CONFIRMATION_REQUIRED
  const { body: v2Detail } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`, undefined, "GET", 200);
  const b2 = v2Detail.book;
  await adminClient.fetch(
    "/staff/admin/pricing/books",
    {
      id: pricingBookId,
      code: b2.code,
      name_zh: b2.name_zh,
      name_en: b2.name_en,
      description_zh: b2.description_zh,
      description_en: b2.description_en,
      currency: b2.currency,
      rounding_mode: b2.rounding_mode,
      auto_volume_discount_enabled: false,
      minimum_order_cents: 500000,
      order_fixed_fee_cents: 500,
      max_online_quantity: b2.max_online_quantity,
      max_online_total_cents: b2.max_online_total_cents,
      quote_validity_hours: b2.quote_validity_hours,
      complexity_rates: b2.complexity_rates,
      module_rates: b2.module_rates,
      service_rules: b2.service_rules,
    },
    "POST",
    200,
  );
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "v3 fixed+min fee" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "publish v3" }, "POST", 200);

  const singleOverClient = new Client();
  const singleOverDraft = await singleOverClient.fetch(
    "/public/estimate-drafts",
    {
      mode: "quick",
      locale: "en-US",
      source_route: "/pricing",
      service_groups: [
        { group_id: "g_single_350", service_type: "inspection", product_type_code: "t_shirt", base_qty: 350, preset: "basic", modules: [] },
      ],
    },
    "POST",
    201,
  );
  assert.equal(singleOverDraft.body.estimate.manual_quote_required, true);
  assert(singleOverDraft.body.estimate.order_fixed_fee_cents === 500);
  assert(singleOverDraft.body.estimate.minimum_topup_cents > 0);
  await registerCustomerViaOnboarding(singleOverClient, `w33-s350-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  const singleOverPrev = await singleOverClient.fetch("/me/draft-claims/preview", { draft_token: singleOverDraft.body.draft_token }, "POST", 200);
  assert.equal(singleOverPrev.body.evaluation.manual_quote_required, true);
  assert.equal(singleOverPrev.body.evaluation.current_total_cents, null);
  assert.equal(singleOverPrev.body.evaluation.price_changed, false);
  const singleOverClaim = await singleOverClient.fetch(
    "/me/draft-claims",
    { draft_token: singleOverDraft.body.draft_token, strategy: "claim_new" },
    "POST",
    201,
  );
  assert.equal(singleOverClaim.body.reprice_summary.manual_quote_required, true);
  assert.equal(singleOverClaim.body.reprice_summary.total_cents, null);

  // Track 2A handoff: M02 specified measurement_selection saved in anonymous draft survives preview + claim_new into cart group snapshot
  const anonM02Client = new Client();
  const { body: catPayload } = await anonM02Client.fetch("/catalog", undefined, "GET", 200);
  const tshirtInfo = catPayload.knowledge_catalog.product_types.find((p: { code: string }) => p.code === "t_shirt");
  assert(tshirtInfo?.measurement_template_version_id && tshirtInfo?.measurement_point_options?.length >= 4);
  const m02Selection = {
    mode: "specified" as const,
    template_version_id: String(tshirtInfo.measurement_template_version_id),
    point_ids: (tshirtInfo.measurement_point_options as Array<{ point_id: string }>).slice(0, 4).map((p) => p.point_id),
  };
  const m02Draft = await anonM02Client.fetch(
    "/public/estimate-drafts",
    {
      mode: "advanced",
      locale: "en-US",
      source_route: "/pricing",
      service_groups: [
        {
          group_id: "g_m02_claim",
          service_type: "inspection",
          product_type_code: "t_shirt",
          base_qty: 4,
          preset: "custom",
          modules: [
            {
              module_code: "M02",
              option_code: "points_3",
              extra_points: 1,
              coverage_mode: "exact_count",
              coverage_qty: 4,
              measurement_selection: m02Selection,
            },
          ],
        },
      ],
    },
    "POST",
    201,
  );
  await registerCustomerViaOnboarding(anonM02Client, `w33-m02-${randomUUID().slice(0, 8)}@qcw.test`, termsIds);
  await anonM02Client.fetch("/me/draft-claims/preview", { draft_token: m02Draft.body.draft_token }, "POST", 200);
  const m02Claimed = await anonM02Client.fetch(
    "/me/draft-claims",
    { draft_token: m02Draft.body.draft_token, strategy: "claim_new" },
    "POST",
    201,
  );
  const claimedM02Cov = m02Claimed.body.bundle.service_groups[0].module_coverages.find(
    (c: { module_code: string }) => c.module_code === "M02",
  );
  assert.deepEqual(claimedM02Cov?.pricing_snapshot?.measurement_selection, m02Selection);
});
