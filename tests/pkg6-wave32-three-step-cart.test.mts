import { extractPdfText } from "./_helpers/pdf-inspection";
import { reportPhoto } from "./_helpers/report-photo";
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
        ...(method === "GET" || !csrf ? {} : { "x-csrf-token": csrf }),
        ...(method === "GET" ? {} : { "idempotency-key": key }),
        origin: appOrigin,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, path.split("?")[0]);
    for (const h of res.headers.getSetCookie()) {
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
    return { status: res.status, body: parsed };
  }

  async fetchRaw(path: string) {
    const res = await handle(new Request(appOrigin+"/api/v1"+path,{
      headers:{cookie:[...this.jar].map(([k,v])=>k+"="+v).join("; "),origin:appOrigin},
    }),path.split("?")[0]);
    assert.equal(res.status,200,path);
    return {buffer:Buffer.from(await res.arrayBuffer())};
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

async function createIsolatedCustomer(email: string, orgName: string, receivingCode: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  await pool.query(
    `INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en', 'active')`,
    [userId, orgName],
  );
  const emailId = randomUUID();
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, true, true, now())`,
    [emailId, userId, email, email],
  );
  await pool.query(
    `INSERT INTO auth_identities (id, user_id, email_id, provider, issuer, subject, status, linked_at)
     VALUES ($1, $2, $3, 'email_otp', 'qcwarehouse', $4, 'active', now())`,
    [randomUUID(), userId, emailId, emailId],
  );
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, orgName]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`,
    [userId, orgId, receivingCode],
  );
  await pool.query(
    `INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status) VALUES ($1, $2, $3, 'active')`,
    [orgId, userId, receivingCode],
  );
  return { userId, orgId, email, receivingCode };
}

async function insertWarehouseItem(orgId: string, receivedBy: string, itemCode: string, itemId = randomUUID()) {
  const pkgId = randomUUID();
  const pkgCode = `P-${randomUUID().slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, received_quantity, state)
     VALUES ($1, $2, $3, $4, now(), 1, 'checked_in')`,
    [pkgId, pkgCode, orgId, receivedBy],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, org_id, package_id, intake_batch_id, code, identity_state, condition_state, custody_state, received_at)
     VALUES ($1, $2, $3, $4, $5, 'identified', 'good', 'stored', now())`,
    [itemId, orgId, pkgId, randomUUID(), itemCode],
  );
  return itemId;
}

let tShirtId: string;
let measurementCapId: string;
let pricingBookId: string;
let legalEntityId: string;
let merchantInstanceId: string;
let customerA: { userId: string; orgId: string; email: string; receivingCode: string };
let customerB: { userId: string; orgId: string; email: string; receivingCode: string };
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

  const capTool = await adminClient.fetch("/staff/admin/capabilities", {
    code: "measurement_tool",
    method: "calibrated_tape_ruler",
  }, "POST", 200);
  measurementCapId = capTool.body.id;

  reviewerClient = new Client();
  await reviewerClient.loginWithMfa("reviewer@qcw.test", true);
  await reviewerClient.fetch(`/staff/admin/capabilities/${measurementCapId}/approve`, {}, "POST", 200);

  for (const module of ["M03", "M04", "M06", "M07", "M08"]) {
    const { body: checks } = await adminClient.fetch(`/staff/admin/knowledge/entities/check_item?module_code=${module}`);
    await reviewerClient.fetch("/staff/admin/knowledge/entities/check_item/batch-publish", {
      ids: checks.items.map((item: { id: string }) => item.id), note: "Isolated visual check procedures",
    }, "POST", 200);
  }

  const { body: modList } = await adminClient.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerClient.fetch("/staff/admin/knowledge/entities/inspection_module/batch-publish", {
    ids: modList.items.map((m: { id: string }) => m.id),
    public_sellable: true,
    note: "Publish modules for Wave 32",
  }, "POST", 200);

  const { body: mtList } = await adminClient.fetch("/staff/admin/measurement-templates");
  await reviewerClient.fetch("/staff/admin/measurement-templates/batch-publish", {
    ids: (mtList.templates ?? []).map((t: { id: string }) => t.id),
    note: "Publish measurement templates for Wave 32",
  }, "POST", 200);

  const { body: ptList } = await adminClient.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items
    .filter((p: { category_slug: string }) => p.category_slug === "apparel")
    .map((p: { id: string }) => p.id);
  await reviewerClient.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
    ids: apparelPts,
    public_sellable: true,
    note: "Publish apparel product types for Wave 32",
  }, "POST", 200);

  const { body: booksRes } = await adminClient.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected apparel_modular_usd book");
  pricingBookId = book.id;
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "wave32 seed" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "wave32 publish" }, "POST", 200);

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;

  const leRow = (await pool.query<{ id: string }>(`SELECT id FROM legal_entities LIMIT 1`)).rows[0];
  if (leRow) {
    legalEntityId = leRow.id;
  } else {
    legalEntityId = randomUUID();
    await pool.query(
      `INSERT INTO legal_entities (id, entity_code, entity_type, public_trade_name, legal_name, jurisdiction, contact_email, service_address, status)
       VALUES ($1, $2, 'company', 'QCW Test', 'QCW Test LLC', 'US', 'legal@qcw.test', '100 Main St', 'active')`,
      [legalEntityId, `LE-W32-${randomUUID().slice(0, 6)}`],
    );
  }
  const miRow = (await pool.query<{ id: string }>(`SELECT id FROM merchant_instances WHERE legal_entity_id = $1 LIMIT 1`, [legalEntityId])).rows[0];
  if (miRow) {
    merchantInstanceId = miRow.id;
  } else {
    merchantInstanceId = randomUUID();
    await pool.query(
      `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, supported_currencies, settlement_account_masked, status)
       VALUES ($1, $2, 'stripe', 'sandbox', $3, $4, ARRAY['USD'], '****1234', 'accepting_new')`,
      [merchantInstanceId, `MI-W32-${randomUUID().slice(0, 6)}`, legalEntityId, `acct_w32_${randomUUID().slice(0, 8)}`],
    );
  }

  customerA = await createIsolatedCustomer(`w32-a-${randomUUID().slice(0, 6)}@qcw.test`, "Wave32 Cust A", `QCW-W32A-${randomUUID().slice(0, 4).toUpperCase()}`);
  customerB = await createIsolatedCustomer(`w32-b-${randomUUID().slice(0, 6)}@qcw.test`, "Wave32 Cust B", `QCW-W32B-${randomUUID().slice(0, 4).toUpperCase()}`);
});

after(async () => {
  await pool.end();
});

test("TASK-205 (1/4): Zero-profile 3-step cart, 50-pc single row, 3x$5=$15 parity, compare T05, batch apply, single checkout min fee, T03 & price drift", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);

  // GET /cart MUST be strictly read-only with zero DB write side effect when empty
  const beforeCartsCount = Number((await pool.query<{ c: string }>(`SELECT count(*)::text c FROM commerce_carts WHERE org_id = $1`, [customerA.orgId])).rows[0]!.c);
  const emptyCart = await clientA.fetch("/cart", undefined, "GET", 200);
  assert.equal(emptyCart.body.cart, null);
  assert.deepEqual(emptyCart.body.service_groups, []);
  const afterCartsCount = Number((await pool.query<{ c: string }>(`SELECT count(*)::text c FROM commerce_carts WHERE org_id = $1`, [customerA.orgId])).rows[0]!.c);
  assert.equal(afterCartsCount, beforeCartsCount, "GET /cart must not write DB rows");

  // GET /me/commerce/catalog exposes apparel ONLY and strips internal L1-L5 codes
  const catRes = await clientA.fetch("/me/commerce/catalog", undefined, "GET", 200);
  assert.equal(catRes.body.pricing_available, true);
  assert(catRes.body.product_types.some((p: { code: string }) => p.code === "t_shirt"));
  assert(!catRes.body.product_types.some((p: { category_slug: string }) => p.category_slug !== "apparel"));
  assert(!JSON.stringify(catRes.body).match(/"complexity_rates"|"BASE_L[1-5]"|"L[1-5]"/));

  // Create cart with zero B2B profile, zero SKU/PO/photos; UI locale zh-CN stays decoupled from report locale en-US
  const cartCreated = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "zh-CN" }, "POST", 201);
  const cartId = cartCreated.body.cart.id as string;

  // Group 1: 3-pc $5 base must calculate strictly $15 (1500 cents)
  const g3 = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );
  assert.equal(g3.body.service_group.quoted_total_cents, 1500, "3 × $5 MUST equal $15.00 (1500 cents)");

  // Group 2: 50 inbound / 20 inspected partial batch in ONE single row, plus percentage M02 (50% of 20 = 10 -> $120) + 5 M04 dedicated ($35) => 20*500 + 10*1200 + 5*700 = 25500
  const g50 = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 50,
      purchased_base_inspection_qty: 20,
      is_full_batch_inbound: true,
      sampling_strategy: "percentage",
      preset: "custom",
      module_coverages: [
        { module_code: "M02", coverage_qty: 10, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0, pricing_snapshot: { coverage_mode: "percentage", coverage_pct: 50 } },
        { module_code: "M04", coverage_qty: 5, overlap_mode: "dedicated_sample", unit_cents: 0, subtotal_cents: 0 },
      ],
    },
    "POST",
    201,
  );
  assert.equal(g50.body.service_group.expected_inbound_qty, 50);
  assert.equal(g50.body.service_group.purchased_base_inspection_qty, 20);
  assert.equal(g50.body.service_group.quoted_total_cents, 25500);

  // Compare service T05: differing optional variant sizes rejected without confirmation, accepted once confirmed
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "compare",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
      optional_variant_matrix: [{ size: "M" }, { size: "L" }],
    },
    "POST",
    422,
  );
  const gCompare = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "compare",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
      optional_variant_matrix: [{ size: "M" }, { size: "L" }],
      structure_answers: { size_mismatch_confirmed: true },
    },
    "POST",
    201,
  );
  assert.equal(gCompare.body.service_group.service_type, "compare");

  // Duplicate Group 1 & Batch-Apply M04 with dry_run preview + confirm apply
  const dupRes = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups/${g3.body.service_group.id}/duplicate`,
    {},
    "POST",
    201,
  );
  assert.equal(dupRes.body.service_groups.length, 4);
  const dupGroupId = dupRes.body.service_groups[3].id as string;

  const dryBatch = await clientA.fetch(
    `/me/commerce/carts/${cartId}/apply-modules-batch`,
    {
      source_group_id: g50.body.service_group.id,
      target_group_ids: [dupGroupId],
      modules: [
        { module_code: "M04", coverage_qty: 5, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 },
        { module_code: "M99_FAKE", coverage_qty: 1, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 },
      ],
      dry_run: true,
    },
    "POST",
    200,
  );
  assert.equal(dryBatch.body.dry_run, true);
  assert.equal(dryBatch.body.previews[0].skipped_modules[0].module_code, "M99_FAKE");
  // M04 bounded to dupGroup's 3 units: 3*500 + 3*700 = 3600 cents
  assert.equal(dryBatch.body.previews[0].next_total_cents, 3600);

  await clientA.fetch(
    `/me/commerce/carts/${cartId}/apply-modules-batch`,
    {
      source_group_id: g50.body.service_group.id,
      target_group_ids: [dupGroupId],
      modules: [{ module_code: "M04", coverage_qty: 5, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 }],
      dry_run: false,
    },
    "POST",
    200,
  );

  // T03 ACK_REQUIRED check before checkout
  await clientA.fetch(
    "/cart/checkout",
    {
      cart_id: cartId,
      report_locale_set: ["en-US", "zh-CN"],
      primary_report_locale: "en-US",
      acknowledgements: {
        terms_accepted: true,
        scope_limitations_accepted: true,
        storage_policy_accepted: true,
        no_aql_certification_accepted: false,
      },
    },
    "POST",
    422,
  );

  // Reprice baseline and verify shipping disclosure (null, NEVER $0)
  const rep1 = await clientA.fetch(`/me/commerce/carts/${cartId}/reprice`, {}, "POST", 200);
  assert.equal(rep1.body.summary.post_inspection_charges.domestic_shipping.status, "estimated_later");
  assert.equal(rep1.body.summary.post_inspection_charges.domestic_shipping.amount_cents, null);
  assert.equal(rep1.body.summary.post_inspection_charges.storage.free_days, 15);

  // Checkout v1 succeeds and freezes snapshot
  const chk1 = await clientA.fetch(
    "/cart/checkout",
    {
      cart_id: cartId,
      report_locale_set: ["en-US", "zh-CN"],
      primary_report_locale: "en-US",
      acknowledgements: {
        terms_accepted: true,
        scope_limitations_accepted: true,
        storage_policy_accepted: true,
        no_aql_certification_accepted: true,
      },
    },
    "POST",
    200,
  );
  assert.equal(chk1.body.payment_handoff.target_task, "TASK-207");
  assert.deepEqual(chk1.body.cart.report_locale_set, ["en-US", "zh-CN"]);

  // Publish Pricing Book v2 with order_fixed_fee_cents=500 & minimum_order_cents=200000 ($2000) to verify SINGLE-CHECKOUT fee scoping & PRICE_CHANGED_RECONFIRM_REQUIRED!
  const { body: bookDetail } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`, undefined, "GET", 200);
  await adminClient.fetch(
    "/staff/admin/pricing/books",
    {
      id: pricingBookId,
      code: bookDetail.book.code,
      name_zh: bookDetail.book.name_zh,
      name_en: bookDetail.book.name_en,
      description_zh: bookDetail.book.description_zh,
      description_en: bookDetail.book.description_en,
      currency: bookDetail.book.currency,
      rounding_mode: bookDetail.book.rounding_mode,
      auto_volume_discount_enabled: false,
      minimum_order_cents: 200000,
      order_fixed_fee_cents: 500,
      max_online_quantity: bookDetail.book.max_online_quantity,
      max_online_total_cents: bookDetail.book.max_online_total_cents,
      quote_validity_hours: bookDetail.book.quote_validity_hours,
      complexity_rates: bookDetail.book.complexity_rates,
      module_rates: bookDetail.book.module_rates,
      service_rules: bookDetail.book.service_rules,
    },
    "POST",
    200,
  );
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "v2 checkout fee test" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "publish v2" }, "POST", 200);

  // Checkout without confirm_price_change triggers 409 PRICE_CHANGED_RECONFIRM_REQUIRED
  await clientA.fetch(
    "/cart/checkout",
    {
      cart_id: cartId,
      acknowledgements: {
        terms_accepted: true,
        scope_limitations_accepted: true,
        storage_policy_accepted: true,
        no_aql_certification_accepted: true,
      },
      confirm_price_change: false,
    },
    "POST",
    409,
  );

  // With confirm_price_change=true, succeeds and charges order_fixed_fee_cents + minimum_topup ONCE across all 4 groups
  const chk2 = await clientA.fetch(
    "/cart/checkout",
    {
      cart_id: cartId,
      acknowledgements: {
        terms_accepted: true,
        scope_limitations_accepted: true,
        storage_policy_accepted: true,
        no_aql_certification_accepted: true,
      },
      confirm_price_change: true,
    },
    "POST",
    200,
  );
  assert.equal(chk2.body.summary.order_fixed_fee_cents, 500);
  assert.equal(chk2.body.summary.total_cents, 200000);
  assert.equal(
    chk2.body.summary.groups_subtotal_cents + chk2.body.summary.order_fixed_fee_cents + chk2.body.summary.minimum_topup_cents,
    200000,
  );

  // Restore book v3 without checkout min/fixed fee so remaining tests use clean unit pricing
  await adminClient.fetch(
    "/staff/admin/pricing/books",
    {
      id: pricingBookId,
      code: bookDetail.book.code,
      name_zh: bookDetail.book.name_zh,
      name_en: bookDetail.book.name_en,
      description_zh: bookDetail.book.description_zh,
      description_en: bookDetail.book.description_en,
      currency: bookDetail.book.currency,
      rounding_mode: bookDetail.book.rounding_mode,
      auto_volume_discount_enabled: false,
      minimum_order_cents: 0,
      order_fixed_fee_cents: 0,
      max_online_quantity: bookDetail.book.max_online_quantity,
      max_online_total_cents: bookDetail.book.max_online_total_cents,
      quote_validity_hours: bookDetail.book.quote_validity_hours,
      complexity_rates: bookDetail.book.complexity_rates,
      module_rates: bookDetail.book.module_rates,
      service_rules: bookDetail.book.service_rules,
    },
    "POST",
    200,
  );
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "v3 reset fees" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "publish v3" }, "POST", 200);
});

test("TASK-205 (2/4): TASK-228A Golden Sample benchmark matrix (candidate/sealed unpaid/active unpaid/frozen/expired/cross-tenant vs active paid) & capability block", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);

  async function seedRef(
    orgId: string,
    opts: {
      state: string;
      benchmarkState: string;
      settled: boolean;
      contractId: string | null;
      expiresOffsetDays: number;
      frozenReason?: string;
    },
  ) {
    const receivedBy = orgId === customerA.orgId ? customerA.userId : customerB.userId;
    const itemId = await insertWarehouseItem(orgId, receivedBy, `S-${randomUUID().slice(0, 6).toUpperCase()}`);
    const refId = randomUUID();
    await pool.query(
      `INSERT INTO reference_samples (
         id, item_id, org_id, revision, authorization_snapshot, expires_at, state,
         benchmark_state, category_slug, custody_contract_id, custody_receivable_settled, frozen_reason
       ) VALUES (
         $1, $2, $3, 1, '{"seal_code":"SEAL-TEST","category_slug":"apparel"}'::jsonb,
         now() + make_interval(days => $4), $5, $6, 'apparel', $7, $8, $9
       )`,
      [
        refId,
        itemId,
        orgId,
        opts.expiresOffsetDays,
        opts.state,
        opts.benchmarkState,
        opts.contractId,
        opts.settled,
        opts.frozenReason ?? null,
      ],
    );
    return refId;
  }

  const refCandidate = await seedRef(customerA.orgId, { state: "pending_safe_storage", benchmarkState: "candidate", settled: false, contractId: null, expiresOffsetDays: 90 });
  const refSealedUnpaid = await seedRef(customerA.orgId, { state: "pending_safe_storage", benchmarkState: "sealed", settled: false, contractId: null, expiresOffsetDays: 90 });
  const refActiveUnpaid = await seedRef(customerA.orgId, { state: "active", benchmarkState: "active", settled: false, contractId: randomUUID(), expiresOffsetDays: 90 });
  const refFrozen = await seedRef(customerA.orgId, { state: "active", benchmarkState: "frozen", settled: true, contractId: randomUUID(), expiresOffsetDays: 90, frozenReason: "Seal tampered" });
  const refExpired = await seedRef(customerA.orgId, { state: "active", benchmarkState: "active", settled: true, contractId: randomUUID(), expiresOffsetDays: -2 });
  const refCrossTenant = await seedRef(customerB.orgId, { state: "active", benchmarkState: "active", settled: true, contractId: randomUUID(), expiresOffsetDays: 90 });
  const refValidA = await seedRef(customerA.orgId, { state: "active", benchmarkState: "active", settled: true, contractId: randomUUID(), expiresOffsetDays: 90 });

  const gsList = await clientA.fetch("/me/commerce/golden-samples?category_slug=apparel", undefined, "GET", 200);
  assert.equal(gsList.body.reference_match_capability_ready, true);
  assert.equal(gsList.body.callable_samples.length, 1);
  assert.equal(gsList.body.callable_samples[0].reference_sample_id, refValidA);
  const ineligibleIds = new Set(gsList.body.ineligible_samples.map((x: { reference_sample_id: string }) => x.reference_sample_id));
  assert(!ineligibleIds.has(refCrossTenant), "Cross-tenant benchmark MUST NOT leak into customer A list");
  for (const id of [refCandidate, refSealedUnpaid, refActiveUnpaid, refFrozen, refExpired]) {
    assert(ineligibleIds.has(id));
  }

  const cartRes = await clientA.fetch("/me/commerce/carts", {}, "POST", 201);
  const cartId = cartRes.body.cart.id as string;

  // All 6 invalid/cross-tenant benchmarks MUST fail server-side!
  for (const [badRef, expectedStatus] of [
    [refCandidate, 409],
    [refSealedUnpaid, 409],
    [refActiveUnpaid, 409],
    [refFrozen, 409],
    [refExpired, 409],
    [refCrossTenant, 403],
  ] as const) {
    await clientA.fetch(
      `/me/commerce/carts/${cartId}/service-groups`,
      {
        service_type: "reference_match",
        catalog_product_type_id: tShirtId,
        reference_sample_id: badRef,
        expected_inbound_qty: 2,
        purchased_base_inspection_qty: 2,
      },
      "POST",
      expectedStatus,
    );
  }

  // Only valid paid active benchmark succeeds
  const validMatch = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: refValidA,
      expected_inbound_qty: 5,
      purchased_base_inspection_qty: 5,
    },
    "POST",
    201,
  );
  assert.equal(validMatch.body.service_group.locked_benchmark_version, 1);
  // $5*5 + $10 batch call + $8*5 match = 2500 + 1000 + 4000 = 7500 cents
  assert.equal(validMatch.body.service_group.quoted_total_cents, 7500);

  const groupPath = `/me/commerce/carts/${cartId}/service-groups/${validMatch.body.service_group.id}`;
  const measurementCoverage = { module_coverages: [
    {module_code:"M02",coverage_qty:5,overlap_mode:"allow_overlap",unit_cents:0,subtotal_cents:0,
      pricing_snapshot:{option_code:"points_3",extra_points:1}},
  ] };
  const missingBaseline = await clientA.fetch(groupPath,measurementCoverage,"PATCH",422);
  assert.equal(missingBaseline.body.error.code,"MEASUREMENT_SCOPE_UNAVAILABLE");
  const isolatedClient = await pool.connect();
  let scope;
  try {
    const { resolvePurchasedMeasurement } = await import("../packages/core/measurement-execution");
    scope = await resolvePurchasedMeasurement(isolatedClient,"t_shirt","points_3",1);
  } finally {
    isolatedClient.release();
  }
  const values = Object.fromEntries(scope.points.map((point,index)=>[point.point_id,40+index]));
  const snapshotHash = createHash("sha256").update(JSON.stringify(values)).digest("hex");
  async function seedHistoricalArchive(referenceId:string, archiveState:"active"|"sealed", settled:boolean) {
    const id=randomUUID();
    await pool.query(`insert into golden_sample_benchmarks (
      id,benchmark_code,org_id,item_id,reference_sample_id,category_slug,state,seal_code,archived_measurement_spec_hash,
      measurement_snapshot,proposed_by,qa_approved_by,qa_approved_at,sealed_by,sealed_at,custody_receivable_settled
    ) select $1,$2,r.org_id,r.item_id,r.id,'apparel',$7,$3,$4,$5::jsonb,
      author.user_id,reviewer.user_id,now(),author.user_id,now(),$8
      from reference_samples r
      join user_emails author on author.normalized_email='admin@qcw.test'
      join user_emails reviewer on reviewer.normalized_email='reviewer@qcw.test' where r.id=$6`,
    [id,`GS-W32-${id}`,`SEAL-W32-${id}`,snapshotHash,JSON.stringify(values),referenceId,archiveState,settled]);
    return id;
  }
  const incompleteRef=await seedRef(customerA.orgId,{state:"active",benchmarkState:"active",settled:true,
    contractId:randomUUID(),expiresOffsetDays:90});
  await seedHistoricalArchive(incompleteRef,"sealed",false);
  const unverifiedLegacy=await clientA.fetch(`/me/commerce/carts/${cartId}/service-groups`,{
    service_type:"reference_match",catalog_product_type_id:tShirtId,reference_sample_id:incompleteRef,
    expected_inbound_qty:2,purchased_base_inspection_qty:2,
  },"POST",409);
  assert.equal(unverifiedLegacy.body.error.code,"BENCHMARK_VERSION_CHANGED",
    "An incomplete historical measurement archive cannot borrow the reference's active status.");
  const archiveId=await seedHistoricalArchive(refValidA,"active",true);
  await clientA.fetch(groupPath,measurementCoverage,"PATCH",200);
  const pricedWithBaseline = await clientA.fetch(`/me/commerce/carts/${cartId}/reprice`,{});
  const pricedMatch = pricedWithBaseline.body.summary.groups.find((group:any)=>group.group_id===validMatch.body.service_group.id);
  assert.deepEqual(pricedMatch.measurement_execution.reference,{benchmark_id:archiveId,snapshot_hash:snapshotHash,values});

  // Revoke reference_match template capability -> catalog projection & server cart BOTH block matching!
  const refCapRow = (
    await pool.query<{ id: string }>(
      `SELECT cap.id FROM capabilities cap
       JOIN template_capabilities tc ON tc.capability_id = cap.id
       JOIN template_versions tv ON tv.id = tc.template_version_id
       JOIN service_types st ON st.id = tv.service_type_id
       JOIN categories c ON c.id = tv.category_id
       WHERE c.slug = 'apparel' AND st.code = 'reference_match'
       LIMIT 1`,
    )
  ).rows[0]!;
  await adminClient.fetch(`/staff/admin/capabilities/${refCapRow.id}/revoke`, { reason: "Maintenance test" }, "POST", 200);

  const gsAfterRevokeNoParam = await clientA.fetch("/me/commerce/golden-samples", undefined, "GET", 200);
  assert.equal(gsAfterRevokeNoParam.body.reference_match_capability_ready, false, "P1: Omitting category_slug must still enforce capability check");
  assert.equal(gsAfterRevokeNoParam.body.callable_samples.length, 0);

  const gsAfterRevoke = await clientA.fetch("/me/commerce/golden-samples?category_slug=apparel", undefined, "GET", 200);
  assert.equal(gsAfterRevoke.body.reference_match_capability_ready, false);
  assert.equal(gsAfterRevoke.body.callable_samples.length, 0);

  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: refValidA,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    422,
  );

  // Restore capability approval & mark refValidA legacy state='released' (without touching benchmark_state='active') -> P1: must fail closed!
  await pool.query(`UPDATE capabilities SET revoked_at = NULL WHERE id = $1`, [refCapRow.id]);
  await pool.query(`UPDATE reference_samples SET state = 'released' WHERE id = $1`, [refValidA]);
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: refValidA,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    409,
  );
  await pool.query(`UPDATE reference_samples SET state = 'active' WHERE id = $1`, [refValidA]);
});

test("TASK-205 (3/4): T02/T57/AT-01/AT-15/AT-22/G01 admission gates, capability revocation & shadow bags category (zero code edits)", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);
  const cartId = (await clientA.fetch("/me/commerce/carts", {}, "POST", 201)).body.cart.id as string;

  // Create PLANNED 'bags_shadow' category + unpublished product type
  const shadowCatRes = await adminClient.fetch(
    "/staff/admin/categories",
    { slug: "bags_shadow", labels: { en: "Bags Shadow", "zh-CN": "箱包测试" } },
    "POST",
    200,
  );
  const shadowPtRes = await adminClient.fetch(
    "/staff/admin/knowledge/entities/product_type",
    {
      code: "shadow_tote_bag",
      category_slug: "bags_shadow",
      group_code: "bags_non_open",
      group_name_zh: "箱包（未开放）",
      group_name_en: "Bags",
      name_zh: "影子托特包",
      name_en: "Shadow Tote Bag",
      default_complexity_code: "L2",
      billing_unit: "piece",
      applicable_module_codes: ["M01"],
      quote_mode: "online_standard",
      capability_status: "ready",
    },
    "POST",
    200,
  );
  const shadowPtId = shadowPtRes.body.id as string;

  // AT-01 / AT-15: Unapproved category rejected by server & absent in client catalog
  const catBefore = await clientA.fetch("/me/commerce/catalog", undefined, "GET", 200);
  assert(!catBefore.body.product_types.some((p: { code: string }) => p.code === "shadow_tote_bag"));
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: shadowPtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    422,
  );

  // Test T02: unapproved (draft) module M09_UNPUB or unapproved measurement template rejected
  await adminClient.fetch(
    "/staff/admin/knowledge/entities/inspection_module",
    {
      code: "M98",
      name_zh: "未审批模块",
      name_en: "Unapproved Draft Module",
      module_tier: "optional_addon",
      billing_unit: "per_piece",
    },
    "POST",
    200,
  );
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      module_coverages: [{ module_code: "M98", coverage_qty: 2, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 }],
    },
    "POST",
    422,
  );

  // Revoke measurement_tool capability -> M02 blocked cleanly!
  await adminClient.fetch(`/staff/admin/capabilities/${measurementCapId}/revoke`, { reason: "Calibration expired" }, "POST", 200);
  const catNoM02 = await clientA.fetch("/me/commerce/catalog", undefined, "GET", 200);
  assert(!catNoM02.body.modules.some((m: { code: string }) => m.code === "M02"));
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      module_coverages: [{ module_code: "M02", coverage_qty: 2, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 }],
    },
    "POST",
    422,
  );
  // Restore measurement_tool
  await pool.query(`UPDATE capabilities SET revoked_at = NULL WHERE id = $1`, [measurementCapId]);

  // T57: Admin/Reviewer configures & publishes shadow Bags category ONLY via config APIs (ZERO general code edits!)
  const inspectionSvcId = (await pool.query<{ id: string }>(`SELECT id FROM service_types WHERE code = 'inspection' LIMIT 1`)).rows[0]!.id;
  const tplContent = (await pool.query<{ content: unknown }>(`SELECT content FROM template_versions WHERE state = 'PUBLISHED' LIMIT 1`)).rows[0]!.content;
  const bagsCap = await adminClient.fetch("/staff/admin/capabilities", { code: "bags_visual", method: "bags_table" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/capabilities/${bagsCap.body.id}/approve`, {}, "POST", 200);
  const bagsTpl = await adminClient.fetch("/staff/admin/templates", {
    template_key: "bags_shadow_v1",
    category_id: shadowCatRes.body.id,
    service_type_id: inspectionSvcId,
    capability_ids: [bagsCap.body.id],
    content: tplContent,
  }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/templates/${bagsTpl.body.id}/publish`, {}, "POST", 200);
  await adminClient.fetch(`/staff/admin/categories/${shadowCatRes.body.id}/status`, {
    status: "ACTIVE",
    admission_snapshot: { sop_ref: "SOP-BAGS-SHADOW", training_completed: true, equipment_verified: true, pilot_evidence: "PILOT-1" },
  }, "POST", 200);
  await reviewerClient.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
    ids: [shadowPtId],
    public_sellable: true,
    note: "T57 shadow publish",
  }, "POST", 200);

  const catAfterT57 = await clientA.fetch("/me/commerce/catalog", undefined, "GET", 200);
  assert(catAfterT57.body.product_types.some((p: { code: string }) => p.code === "shadow_tote_bag"));

  // M02 without published measurement_template for shadow_tote_bag MUST fail 422 TEMPLATE_NOT_APPROVED
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: shadowPtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      module_coverages: [{ module_code: "M02", coverage_qty: 2, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 }],
    },
    "POST",
    422,
  );

  const bagsGroup = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: shadowPtId,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
    },
    "POST",
    201,
  );
  // L2 $8 * 3 = $24 (2400 cents)
  assert.equal(bagsGroup.body.service_group.quoted_total_cents, 2400);

  // Freeze receivable snapshot BEFORE AT-22 capability revocation
  const frozenLink = await clientA.fetch(
    `/me/commerce/carts/${cartId}/freeze-receivable-link`,
    {
      service_group_id: bagsGroup.body.service_group.id,
      legal_entity_id: legalEntityId,
      merchant_instance_id: merchantInstanceId,
      storage_policy_snapshot: { free_days: 15 },
    },
    "POST",
    201,
  );
  assert.equal(frozenLink.body.link.amount_cents, 2400);

  // AT-22: Revoking bags_visual immediately blocks NEW additions & repricing, while frozen historical snapshot remains intact
  await adminClient.fetch(`/staff/admin/capabilities/${bagsCap.body.id}/revoke`, { reason: "AT-22 withdrawal" }, "POST", 200);
  await clientA.fetch(`/me/commerce/carts/${cartId}/reprice`, {}, "POST", 422);
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: shadowPtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    422,
  );
  const frozenRead = await clientA.fetch(`/me/commerce/carts/${cartId}`, undefined, "GET", 200);
  assert.equal(frozenRead.body.receivable_links.length, 1);
  assert.equal(frozenRead.body.receivable_links[0].amount_cents, 2400);
});

test("TASK-205 (4/4): PAGE-C29 Product History rejects unpaid drafts, prevents auto-merge, and POST /cart/from-history reprices & skips unavailable modules", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);
  const clientB = new Client();
  await clientB.loginWithMfa(customerB.email);

  // Draft/unpaid order cannot precipitate into Product History
  const draftOrderId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state) VALUES ($1, $2, $3, $4, 'draft')`,
    [draftOrderId, `QW-D${randomUUID().slice(0, 6).toUpperCase()}`, customerA.orgId, customerA.userId],
  );
  await clientA.fetch(
    "/me/product-history",
    {
      catalog_product_type_id: tShirtId,
      display_alias: "Unpaid Draft Fake History",
      source_order_id: draftOrderId,
    },
    "POST",
    422,
  );

  // Two distinct verified orders/items with IDENTICAL category/color/size MUST remain separate rows (no auto-merge!)
  const ord1 = randomUUID();
  const ord2 = randomUUID();
  const item1 = randomUUID();
  const item2 = randomUUID();
  for (const [oid, iid, code] of [
    [ord1, item1, `S-${randomUUID().slice(0, 6).toUpperCase()}`],
    [ord2, item2, `S-${randomUUID().slice(0, 6).toUpperCase()}`],
  ]) {
    await pool.query(
      `INSERT INTO orders (id, public_no, org_id, created_by, state) VALUES ($1, $2, $3, $4, 'report_ready')`,
      [oid, `QW-${randomUUID().slice(0, 7).toUpperCase()}`, customerA.orgId, customerA.userId],
    );
    await insertWarehouseItem(customerA.orgId, customerA.userId, code, iid);
  }

  const h1 = await clientA.fetch(
    "/me/product-history",
    {
      catalog_product_type_id: tShirtId,
      display_alias: "Cotton Tee Black M - Supplier 1",
      color_size_hint: { color: "Black", size: "M" },
      default_module_codes: ["M01", "M02", "M99_RETIRED"],
      source_order_id: ord1,
      source_warehouse_item_id: item1,
    },
    "POST",
    201,
  );
  const h2 = await clientA.fetch(
    "/me/product-history",
    {
      catalog_product_type_id: tShirtId,
      display_alias: "Cotton Tee Black M - Supplier 2",
      color_size_hint: { color: "Black", size: "M" },
      default_module_codes: ["M01"],
      source_order_id: ord2,
      source_warehouse_item_id: item2,
    },
    "POST",
    201,
  );
  assert.notEqual(h1.body.item.id, h2.body.item.id, "Distinct items/suppliers MUST NOT auto-merge");

  // Cross-tenant reorder rejected cleanly
  await clientB.fetch(
    "/cart/from-history",
    { history_product_id: h1.body.item.id, expected_inbound_qty: 2, purchased_base_inspection_qty: 2 },
    "POST",
    404,
  );

  // Reorder from h1 creates/uses cart, recalculates LIVE price ($5*4 + $12*4 = $68 => 6800 cents), skips M99_RETIRED, never copies old order ID!
  const cartB = await clientA.fetch("/me/commerce/carts", {}, "POST", 201);
  const reorder = await clientA.fetch(
    "/cart/from-history",
    {
      history_product_id: h1.body.item.id,
      cart_id: cartB.body.cart.id,
      expected_inbound_qty: 4,
      purchased_base_inspection_qty: 4,
      reuse_modules: true,
    },
    "POST",
    201,
  );
  assert.deepEqual(reorder.body.skipped_unavailable_modules, ["M99_RETIRED"]);
  assert.equal(reorder.body.service_group.quoted_total_cents, 6800);
  assert.equal(reorder.body.service_group.converted_order_id, null);

  // P2: Cross-tenant/unknown source_report_version_id rejected on Product History
  await clientA.fetch(
    "/me/product-history",
    {
      catalog_product_type_id: tShirtId,
      display_alias: "Invalid Report Link",
      source_report_version_id: randomUUID(),
    },
    "POST",
    403,
  );

  // P2: Lowering purchased_base_inspection_qty clamps module_coverages cleanly (4 -> 2, total $10+$24=3400)
  const lowered = await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups/${reorder.body.service_group.id}`,
    { expected_inbound_qty: 2, purchased_base_inspection_qty: 2 },
    "PATCH",
    200,
  );
  const updatedGrp = lowered.body.service_groups.find((g: { id: string }) => g.id === reorder.body.service_group.id);
  assert.equal(updatedGrp.module_coverages[0].coverage_qty, 2);
  assert.equal(updatedGrp.quoted_total_cents, 3400);

  // P1: Quote-substitution with archive_new_golden_samples mismatch blocked (409); valid quote attach + PATCH clears pricing_quote_id for clean freeze!
  const formalQuote = await clientA.fetch(
    "/pricing/quote",
    { service_type: "inspection", product_type_code: "t_shirt", base_qty: 2, quote_kind: "formal", archive_new_golden_samples: 0 },
    "POST",
    201,
  );
  await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      pricing_quote_id: formalQuote.body.quote_id,
      archive_new_golden_samples: 1,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    409,
  );
  const qAttached = await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      pricing_quote_id: formalQuote.body.quote_id,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    201,
  );
  const editedAttached = await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups/${qAttached.body.service_group.id}`,
    { expected_inbound_qty: 3, purchased_base_inspection_qty: 3 },
    "PATCH",
    200,
  );
  const patchedGrp = editedAttached.body.service_groups.find((g: { id: string }) => g.id === qAttached.body.service_group.id);
  assert.equal(patchedGrp.pricing_quote_id, null, "PATCH must clear stale pricing_quote_id");

  // Re-audit P2 #1 & #2: Percentage formal quote attaches cleanly; batch-apply & reprice clear pricing_quote_id so freeze succeeds!
  const pctQuote = await clientA.fetch(
    "/pricing/quote",
    {
      service_type: "inspection",
      product_type_code: "t_shirt",
      base_qty: 10,
      quote_kind: "formal",
      modules: [{ module_code: "M02", option_code: "points_3", coverage_mode: "percentage", coverage_pct: 50 }],
    },
    "POST",
    201,
  );
  const pctAttached = await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      pricing_quote_id: pctQuote.body.quote_id,
      expected_inbound_qty: 10,
      purchased_base_inspection_qty: 10,
      module_coverages: [
        { module_code: "M02", coverage_qty: 5, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0, pricing_snapshot: { option_code: "points_3" } },
      ],
    },
    "POST",
    201,
  );
  assert.equal(pctAttached.body.service_group.pricing_quote_id, pctQuote.body.quote_id);

  // Batch-apply adds M04 to pctAttached -> clears stale pricing_quote_id so freeze-receivable-link succeeds!
  const batchAfterQuote = await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/apply-modules-batch`,
    {
      target_group_ids: [pctAttached.body.service_group.id],
      modules: [
        { module_code: "M02", coverage_qty: 5, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0, pricing_snapshot: { option_code: "points_3" } },
        { module_code: "M04", coverage_qty: 3, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 },
      ],
      dry_run: false,
    },
    "POST",
    200,
  );
  const batGrp = batchAfterQuote.body.bundle.service_groups.find((g: { id: string }) => g.id === pctAttached.body.service_group.id);
  assert.equal(batGrp.pricing_quote_id, null, "Batch apply must clear stale pricing_quote_id");
  await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/freeze-receivable-link`,
    {
      service_group_id: pctAttached.body.service_group.id,
      legal_entity_id: legalEntityId,
      merchant_instance_id: merchantInstanceId,
    },
    "POST",
    201,
  );

  // Reprice on a quote-attached group ALSO clears stale pricing_quote_id
  const reAttached = await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      pricing_quote_id: formalQuote.body.quote_id,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
    },
    "POST",
    201,
  );
  const repricedAfterQuote = await clientA.fetch(`/me/commerce/carts/${cartB.body.cart.id}/reprice`, {}, "POST", 200);
  const repricedGrp = repricedAfterQuote.body.bundle.service_groups.find((g: { id: string }) => g.id === reAttached.body.service_group.id);
  assert.equal(repricedGrp.pricing_quote_id, null, "Reprice must clear stale pricing_quote_id");

  // P2: Reprice & freeze rejected on non-editable ('converted') cart (409 CART_NOT_EDITABLE)
  await pool.query(`UPDATE commerce_carts SET status = 'converted' WHERE id = $1`, [cartB.body.cart.id]);
  await clientA.fetch(`/me/commerce/carts/${cartB.body.cart.id}/reprice`, {}, "POST", 409);
  await clientA.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/freeze-receivable-link`,
    { legal_entity_id: legalEntityId, merchant_instance_id: merchantInstanceId },
    "POST",
    409,
  );
});

test("TASK-205: published construction conditions govern estimates, restored carts and payment", async () => {
  const productCode = "detachable_parts_jacket";
  const condition = "detachable_liner_or_hood";
  const visitor = new Client();
  const clientB = new Client();
  await clientB.loginWithMfa(customerB.email);
  const group = { group_id: "conditional-jacket", product_type_code: productCode, base_qty: 3, preset: "basic" };
  const requestEstimate = (answers?: Record<string, boolean>) => ({
    service_groups: [{ ...group, ...(answers ? { structure_answers: answers } : {}) }],
  });
  const estimate = async (answers?: Record<string, boolean>) =>
    (await visitor.fetch("/public/estimate", requestEstimate(answers))).body;

  const unconfigured = await estimate();
  assert.equal(unconfigured.groups[0].structure_quote_status, "manual");
  assert.equal(unconfigured.total_cents, null);

  const { body: { book } } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`);
  const saveBook = (conditional_answers: Record<string, boolean>, status: number) => adminClient.fetch(
    "/staff/admin/pricing/books", {
      ...book,
      product_type_overrides: {
        ...book.product_type_overrides,
        [productCode]: { unit_cents: 1900, conditional_answers },
      },
    }, "POST", status);
  const invalid = await saveBook({ invented_question: false }, 422);
  assert.equal(invalid.body.error.code, "INVALID_CONDITIONAL_PRICING");
  await saveBook({ [condition]: false }, 200);
  assert.equal((await estimate({ [condition]: false })).total_cents, null, "Draft rules cannot affect customer prices");
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, {}, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, {}, "POST", 200);

  const missing = await estimate();
  assert.equal(missing.groups[0].structure_quote_status, "needs_details");
  assert.deepEqual(missing.groups[0].line_items, []);
  assert.equal(missing.groups[0].subtotal_cents, null);
  assert.equal(missing.total_cents, null);
  assert.equal(missing.can_checkout_online, false);

  const asConfigured = await estimate({ [condition]: false });
  assert.equal(asConfigured.groups[0].structure_quote_status, "eligible");
  assert.equal(asConfigured.groups[0].subtotal_cents, 5700);
  assert.equal((await estimate({ [condition]: true })).groups[0].structure_quote_status, "manual");
  const formalWithoutAnswers = await clientB.fetch("/pricing/quote", { product_type_code: productCode, base_qty: 3 }, "POST", 422);
  assert.equal(formalWithoutAnswers.body.error.code, "MANUAL_QUOTE_REQUIRED");

  const { body: catalog } = await clientB.fetch("/me/commerce/catalog");
  const product = catalog.product_types.find((p: { code: string }) => p.code === productCode);
  assert.deepEqual(product.conditional_questions.map((question: { key: string }) => question.key), [condition]);
  assert.equal(product.unit_base_cents, null);
  assert(!Object.hasOwn(product, "conditional_answers"));

  const { body: draft } = await visitor.fetch("/public/estimate-drafts", requestEstimate({ [condition]: false }), "POST", 201);
  await visitor.loginWithMfa(customerB.email);
  const { body: claimed } = await visitor.fetch("/me/draft-claims", {
    draft_token: draft.draft_token, strategy: "keep_separate", acknowledge_price_change: true,
  }, "POST", 201);
  const draftCart = await clientB.fetch(`/cart?cart_id=${claimed.target_cart_id}`);
  const restored = draftCart.body.service_groups.find((row: { catalog_code: string }) => row.catalog_code === productCode);
  assert.equal(restored.structure_answers[condition], false);
  assert.equal(restored.quoted_total_cents, 5700);

  const cartId = draftCart.body.cart.id;
  const path = `/me/commerce/carts/${cartId}`;
  await clientB.fetch(`${path}/service-groups/${restored.id}`, { structure_answers: { [condition]: true } }, "PATCH");
  const manual = await clientB.fetch(`${path}/reprice`, {}, "POST");
  assert.equal(manual.body.summary.groups[0].structure_quote_status, "manual");
  assert.equal(manual.body.summary.total_cents, null);
  const payment = {
    channel: "stripe", confirm_price_change: true,
    acknowledgements: {
      terms_accepted: true, scope_limitations_accepted: true,
      storage_policy_accepted: true, no_aql_certification_accepted: true,
    },
  };
  const blocked = await clientB.fetch(`/cart/${cartId}/pay`, payment, "POST", 422);
  assert.equal(blocked.body.error.code, "MANUAL_QUOTE_REQUIRED");
  const orders = await pool.query("select id from orders where commerce_cart_id = $1", [cartId]);
  assert.equal(orders.rowCount, 0);

  await clientB.fetch(`${path}/service-groups/${restored.id}`, { structure_answers: { [condition]: false } }, "PATCH");
  const pending = await clientB.fetch(`/cart/${cartId}/pay`, payment);
  const approvedStructure = pending.body.commercial_snapshot.groups[0].priced_structure;
  assert.equal(approvedStructure.length, 1);
  assert.equal(approvedStructure[0].key, condition);
  assert.equal(approvedStructure[0].answer, false);
  const { rows: [orderLine] } = await pool.query(
    "select attributes from order_lines where order_id = $1", [pending.body.order_id],
  );
  assert.deepEqual(orderLine.attributes.priced_structure, approvedStructure);
});

// A warehouse partial-selection flag is not a customer's delivery choice.
// Preserve the real first-batch lock and retry the same request after consent.
async function compileFirstPartialBatch(
  customer: Client, receiver: Client, orderId: string, planId: string, input: { warehouse_id?: string } = {},
) {
  const sendPath = `/orders/${orderId}/send-items`;
  const planPath = `/staff/sampling-plans/${planId}`;
  const key = randomUUID();
  const { body: before } = await customer.fetch(sendPath);
  assert.equal(before.order.id, orderId);
  assert.equal(before.preferences.batch_choice, null);
  assert.equal(before.preferences.effective_group_rules.standard_inspection_supports_independent_batches, false);
  const denied = await receiver.fetch(planPath + "/compile", input, "POST", 409, key);
  assert.equal(denied.body.error.code, "ORDER_GATE_UNSATISFIED");
  const { body: untouched } = await receiver.fetch(planPath);
  assert.equal(untouched.plan.status, "locked");
  assert.equal(untouched.compiled_batch, null);
  assert.deepEqual(untouched.tasks, []);

  const { body: choice } = await customer.fetch(sendPath + "/preferences", {
    confirm_batch_choice: true,
    expected_batch_choice_revision: before.preferences.batch_choice_revision,
    batch_delivery_mode: "independent_first",
    allow_partial_batch_inspection: true,
  });
  const { body: saved } = await customer.fetch(sendPath);
  assert.equal(saved.preferences.batch_choice, "independent_first");
  assert.equal(saved.preferences.batch_choice_revision, before.preferences.batch_choice_revision + 1);
  assert.equal(saved.preferences.batch_choice_at, choice.batch_choice_at);
  assert(Number.isFinite(Date.parse(saved.preferences.batch_choice_at)));
  const result = await receiver.fetch(planPath + "/compile", input, "POST", 200, key);
  assert.equal(result.body.compiled_batch.is_partial_batch, true);
  return result;
}

test("UX-C02: 50 units in six declared variants survive checkout and identify the correct received positions", async () => {
  const customer = new Client();
  await customer.loginWithMfa(customerA.email);
  const other = new Client();
  await other.loginWithMfa(customerB.email);
  const receiver = new Client();
  await receiver.loginWithMfa("receiving@qcw.test");
  const { body: { cart } } = await customer.fetch("/me/commerce/carts", {}, "POST", 201);
  const groups = `/me/commerce/carts/${cart.id}/service-groups`;
  const { body: { service_group: group } } = await customer.fetch(groups, {
    catalog_product_type_id: tShirtId,
    service_type: "inspection",
    preset: "basic",
    purchased_base_inspection_qty: 50,
    expected_inbound_qty: 50,
  }, "POST", 201);

  const variants = [9, 9, 8, 8, 8, 8].map((inspection_qty, index) => ({
    variant_id: randomUUID(), sku_code: `TEE-${index + 1}`,
    color: index % 2 === 0 ? "Black" : "Blue",
    size: ["S", "M", "L"][Math.floor(index / 2)]!,
    supplier_alias: `Supplier ${(index % 3) + 1}`,
    purchase_order_ref: `PO-${(index % 5) + 1}`,
    inspection_qty,
  }));
  const editPath = `${groups}/${group.id}`;
  await other.fetch(editPath, { optional_variant_matrix: variants }, "PATCH", 404);
  const badQty = await customer.fetch(editPath, { optional_variant_matrix: variants.slice(1) }, "PATCH", 422);
  assert.equal(badQty.body.error.code, "VARIANT_QUANTITY_MISMATCH");
  const overlap = [{ ...variants[0]!, color: "", size: "" }, ...variants.slice(1)];
  overlap[1] = { ...overlap[1]!, sku_code: overlap[0]!.sku_code };
  const badVariant = await customer.fetch(editPath, { optional_variant_matrix: overlap }, "PATCH", 422);
  assert.equal(badVariant.body.error.code, "INVALID_VARIANT_MATRIX");
  const { body: { service_groups } } = await customer.fetch(editPath, { optional_variant_matrix: variants }, "PATCH");
  assert.deepEqual(service_groups[0].optional_variant_matrix, variants);
  const first = variants[0]!;
  const sixth = variants[5]!;
  const allocations = { [first.variant_id]: 1, [sixth.variant_id]: 1 };
  const scopedModule = {
    module_code: "M02", coverage_qty: 2, overlap_mode: "allow_overlap",
    pricing_snapshot: { option_code: "points_5", variant_allocations: allocations },
  };
  const invalidAllocations = [
    { ...scopedModule, coverage_qty: 1 },
    { ...scopedModule, pricing_snapshot: { ...scopedModule.pricing_snapshot, variant_allocations: { [randomUUID()]: 2 } } },
    { ...scopedModule, pricing_snapshot: { ...scopedModule.pricing_snapshot, coverage_mode: "percentage", coverage_pct: 4 } },
  ];
  for (const invalid of invalidAllocations) {
    const rejected = await customer.fetch(editPath, { module_coverages: [invalid] }, "PATCH", 422);
    assert.equal(rejected.body.error.code, "INVALID_VARIANT_ALLOCATION");
  }
  const unavailable = await customer.fetch(editPath, { module_coverages: [{
    ...scopedModule, pricing_snapshot: { ...scopedModule.pricing_snapshot, option_code: "points_8", extra_points: 1 },
  }] }, "PATCH", 422);
  assert.equal(unavailable.body.error.code, "MEASUREMENT_SCOPE_UNAVAILABLE");
  const { body: scaleCapability } = await adminClient.fetch("/staff/admin/capabilities", {
    code: "calibrated_scale", method: "Isolated scale capability fixture",
  }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/capabilities/${scaleCapability.id}/approve`, {}, "POST", 200);
  const { body: knowledge } = await adminClient.fetch("/staff/admin/knowledge/entities/check_item?module_code=M05");
  const weighingChecks = knowledge.items.filter((check: any) => [
    "CHK_M05_GARMENT_GROSS_WEIGHT", "CHK_M05_DESTRUCTIVE_GSM_CUT",
  ].includes(check.code));
  assert.equal(weighingChecks.length, 2);
  const weightModule = {
    module_code: "M05", coverage_qty: 1, overlap_mode: "allow_overlap",
    pricing_snapshot: { option_code: "garment_weight", variant_allocations: { [sixth.variant_id]: 1 } },
  };
  const unpublished = await customer.fetch(editPath, { module_coverages: [scopedModule, weightModule] }, "PATCH", 422);
  assert.equal(unpublished.body.error.code, "WEIGHING_SCOPE_UNAVAILABLE");
  await reviewerClient.fetch("/staff/admin/knowledge/entities/check_item/batch-publish", {
    ids: weighingChecks.map((check: any) => check.id), note: "Isolated M05 test procedures",
  }, "POST", 200);
  const gsmModule = { ...weightModule, pricing_snapshot: { ...weightModule.pricing_snapshot, option_code: "fabric_gsm_destructive" } };
  const unauthorized = await customer.fetch(editPath, { module_coverages: [gsmModule] }, "PATCH", 422);
  assert.equal(unauthorized.body.error.code, "DESTRUCTIVE_AUTHORIZATION_REQUIRED");
  const missingCutter = await customer.fetch(editPath, {
    module_coverages: [gsmModule], customer_authorized_destructive: true,
  }, "PATCH", 422);
  assert.equal(missingCutter.body.error.code, "CAPABILITY_NOT_READY");
  const colorModule = { ...scopedModule, module_code: "M03", pricing_snapshot: { option_code: "standard", variant_allocations: allocations } };
  const fabricModule = { ...weightModule, module_code: "M04", pricing_snapshot: { option_code: "standard", variant_allocations: { [sixth.variant_id]: 1 } } };
  const { body: scoped } = await customer.fetch(editPath, { module_coverages: [scopedModule, colorModule, fabricModule, weightModule] }, "PATCH");
  const pricedModule = scoped.service_groups[0].module_coverages[0];
  assert.equal(pricedModule.coverage_qty, 2);
  assert.equal(pricedModule.subtotal_cents, 2 * pricedModule.unit_cents);
  assert(pricedModule.subtotal_cents > 0);

  const { body: { spec } } = await customer.fetch("/me/size-charts", {
    service_group_id: group.id,
    title: "Variant measurements in inches",
    source_kind: "manual",
    evaluation_mode: "spec_with_tolerance",
    unit: "inch",
    rows: [{
      sku_ref: sixth.sku_code,
      size_label: sixth.size,
      point_code: "pom_shoulder_width",
      point_label: "Shoulder Width",
      circumference_mode: "linear",
      unit: "inch",
      target_value: 16,
      tolerance_plus: 0.5,
      tolerance_minus: 0.5,
    }],
  }, "POST", 201);
  const { body: confirmedSpec } = await customer.fetch(`/me/size-charts/${spec.id}/confirm`, {});
  assert.equal(confirmedSpec.spec.status, "confirmed");

  const paymentRequest = {
    channel: "stripe",
    acknowledgements: {
      terms_accepted: true, scope_limitations_accepted: true,
      storage_policy_accepted: true, no_aql_certification_accepted: true,
    },
  };
  await pool.query(
    `UPDATE commerce_group_module_coverages
       SET pricing_snapshot = pricing_snapshot || jsonb_build_object('measurement_template_version_id', $2::text)
       WHERE service_group_id = $1 AND module_code = 'M02'`,
    [group.id, randomUUID()],
  );
  const drift = await customer.fetch(`/cart/${cart.id}/pay`, paymentRequest, "POST", 409);
  assert.equal(drift.body.error.code, "PRICE_CHANGED_RECONFIRM_REQUIRED");
  const { body: payment } = await customer.fetch(`/cart/${cart.id}/pay`, { ...paymentRequest, confirm_price_change: true });
  assert.equal(payment.commercial_snapshot.groups[0].purchased_base_inspection_qty, 50);
  assert.equal(payment.commercial_snapshot.groups[0].subtotal_cents, 26900 + pricedModule.subtotal_cents);
  assert.deepEqual(payment.commercial_snapshot.groups[0].variants, variants);
  assert.deepEqual(payment.commercial_snapshot.groups[0].variant_module_coverages, [
    { module_code: "M02", option_code: "points_5", allocations },
    { module_code: "M03", option_code: "standard", allocations },
    { module_code: "M04", option_code: "standard", allocations: { [sixth.variant_id]: 1 } },
    { module_code: "M05", option_code: "garment_weight", allocations: { [sixth.variant_id]: 1 } },
  ]);
  const purchase = payment.commercial_snapshot.groups[0].measurement_execution;
  const weight = payment.commercial_snapshot.groups[0].weighing_execution;
  assert.equal(weight.check.key, "finished_garment_weight");
  assert.equal(weight.check.unit, "g");
  assert.equal(weight.customer_authorized_destructive, false);
  assert.deepEqual(payment.commercial_snapshot.groups[0].visual_inspections.map((scope: any) => [scope.module_code, scope.checks.length]), [["M03", 1], ["M04", 2]]);
  assert.equal(purchase.points.length, 5);
  assert(purchase.template_version_id);
  await customer.fetch(`/checkout/demo/${payment.attempt_id}`, {});

  const sendPath = `/orders/${payment.order_id}/send-items`;
  await other.fetch(sendPath, undefined, "GET", 404);
  const { body: send } = await customer.fetch(sendPath);
  assert.deepEqual(send.service_groups[0].variants.map((row: any) => [
    row.sku_code, row.supplier_alias, row.purchase_order_ref, row.quantity,
  ]), variants.map(row => [row.sku_code, row.supplier_alias, row.purchase_order_ref, row.inspection_qty]));

  const { rows: expected } = await pool.query<{
    id: string; order_line_id: string; declared_fields: Record<string, unknown>;
  }>(
    `SELECT e.id, e.order_line_id, e.declared_fields
       FROM expected_items e JOIN order_lines l ON l.id = e.order_line_id
       WHERE l.order_id = $1 ORDER BY e.position`,
    [payment.order_id],
  );
  assert.equal(expected.length, 50);
  for (const variant of variants) {
    const positions = expected.filter(row => row.declared_fields.declared_variant_id === variant.variant_id);
    assert.equal(positions.length, variant.inspection_qty);
    assert(positions.every(row => row.declared_fields.sku_code === variant.sku_code &&
      row.declared_fields.purchase_order_ref === variant.purchase_order_ref && row.declared_fields.size_label === variant.size));
  }

  const itemId = await insertWarehouseItem(customerA.orgId, customerA.userId, `S-${randomUUID().slice(0, 6)}`);
  const { rows: [parcel] } = await pool.query(
    "SELECT p.id, p.revision FROM packages p JOIN warehouse_items w ON w.package_id = p.id WHERE w.id = $1", [itemId],
  );
  const identify = {
    revision: Number(parcel.revision), mode: "same_scope_batch", item_ids: [itemId],
    order_line_id: expected[0]!.order_line_id, auto_create_print_job: false, require_label_readback: false,
  };
  const path = `/staff/packages/${parcel.id}/identify`;
  const wrong = await receiver.fetch(path, { ...identify, observed_attributes: {
    sku_code: sixth.sku_code, color: sixth.color, size: "OTHER",
  } }, "POST", 409);
  assert.equal(wrong.body.error.code, "EXPECTED_VARIANT_MISMATCH");
  await receiver.fetch(path, { ...identify, observed_attributes: { sku_code: sixth.sku_code, color: sixth.color, size: sixth.size } },
    "POST", 200);
  const { rows: links } = await pool.query(
    "SELECT expected_item_id FROM order_line_item_links WHERE item_id = $1 AND unlinked_at IS NULL", [itemId],
  );
  assert.equal(links[0].expected_item_id, expected.find(row => row.declared_fields.sku_code === sixth.sku_code)!.id);

  const planScope = {
    order_id: payment.order_id, order_line_id: expected[0]!.order_line_id, allow_partial_batch: true, selection_method: "full",
  };
  const { rows: [warehouse] } = await pool.query(
    `INSERT INTO warehouses (warehouse_code,name_zh,name_en,status,allow_fulfillment)
     VALUES ('TEST-M05','称重测试仓','Weighing test warehouse','active',true) RETURNING id`,
  );
  await pool.query("UPDATE packages SET warehouse_id = $2 WHERE id = $1", [parcel.id, warehouse.id]);
  await receiver.fetch("/staff/sampling-plans/preview", { ...planScope, allow_partial_batch: false }, "POST", 409);
  const { body: firstBatch } = await receiver.fetch("/staff/sampling-plans/lock", planScope, "POST", 201);
  const { body: firstCompiled } = await compileFirstPartialBatch(
    customer, receiver, payment.order_id, firstBatch.plan.id, { warehouse_id: warehouse.id },
  );
  assert.deepEqual(firstCompiled.tasks.map((task: any) => task.compiled_modules), [["base_inspection", "M02", "M03", "M04", "M05"]]);
  for (const variant of [sixth, variants[1]!, first]) {
    const id = await insertWarehouseItem(customerA.orgId, customerA.userId, `S-${randomUUID().slice(0, 6)}`);
    const { rows: [nextParcel] } = await pool.query(
      "SELECT p.id, p.revision FROM packages p JOIN warehouse_items w ON w.package_id = p.id WHERE w.id = $1", [id],
    );
    await receiver.fetch(`/staff/packages/${nextParcel.id}/identify`, {
      ...identify, revision: Number(nextParcel.revision), item_ids: [id],
      observed_attributes: { sku_code: variant.sku_code, color: variant.color, size: variant.size },
    });
  }
  const { body: nextBatch } = await receiver.fetch("/staff/sampling-plans/lock", planScope, "POST", 201);
  await receiver.fetch(`/staff/sampling-plans/${nextBatch.plan.id}/compile`, {});
  const { rows: assignments } = await pool.query(
    `SELECT e.declared_fields->>'sku_code' AS sku, t.compiled_modules
       FROM inspection_tasks t JOIN order_line_item_links link ON link.id = t.assignment_id
       JOIN expected_items e ON e.id = link.expected_item_id
       WHERE t.compiled_batch_id IS NOT NULL AND t.sampling_plan_version_id = $1 ORDER BY sku`,
    [nextBatch.plan.id],
  );
  assert.deepEqual(assignments, [
    { sku: first.sku_code, compiled_modules: ["base_inspection", "M02", "M03"] },
    { sku: variants[1]!.sku_code, compiled_modules: ["base_inspection"] },
    { sku: sixth.sku_code, compiled_modules: ["base_inspection"] },
  ]);

  const inspector = new Client();
  await inspector.loginWithMfa("inspector@qcw.test");
  const { rows: [baseTask] } = await pool.query(
    `SELECT t.id, link.item_id
       FROM inspection_tasks t JOIN order_line_item_links link ON link.id = t.assignment_id
       JOIN expected_items e ON e.id = link.expected_item_id
       WHERE t.sampling_plan_version_id = $1 AND e.declared_fields->>'sku_code' = $2`,
    [nextBatch.plan.id, variants[1]!.sku_code],
  );
  const taskPath = `/staff/inspection-tasks/${firstCompiled.tasks[0].id}`;
  const basePath = `/staff/inspection-tasks/${baseTask.id}`;
  const { body: measured } = await inspector.fetch(taskPath);
  const { body: base } = await inspector.fetch(basePath);
  const scopedVisualKeys = ["CHK_M03_COLOR_CONSISTENCY", "CHK_M04_SURFACE_TEXTURE_WEAVE", "CHK_M04_FIBER_LABEL_TEXT_CHECK"];
  assert.deepEqual(measured.content.checks.filter((check: any) => scopedVisualKeys.includes(check.key)).map((check: any) => check.key), scopedVisualKeys);
  assert(!base.content.checks.some((check: any) => scopedVisualKeys.includes(check.key)));
  const cmChecks = (detail: any) => detail.content.checks.filter((check: any) => check.unit === "cm").map((check: any) => check.key);
  const boughtIds = purchase.points.map((point: any) => point.point_id);
  assert.deepEqual(cmChecks(measured), boughtIds);
  assert.deepEqual(measured.measurement_diagram_state.points_state.map((point: any) => point.check_key), boughtIds);
  const shoulder = measured.measurement_diagram_state.points_state.find((point: any) => point.check_key === "pom_shoulder_width");
  assert.equal(shoulder.unit, "cm");
  assert.equal(shoulder.target_value, 40.64);
  assert.equal(shoulder.tolerance_plus, 1.27);
  assert.equal(shoulder.tolerance_minus, 1.27);
  assert.deepEqual(cmChecks(base), []);
  assert(!base.content.checks.some((check: any) => ["g", "g/m²"].includes(check.unit)));
  assert.deepEqual(measured.content.checks.filter((check: any) => ["g", "g/m²"].includes(check.unit)), [weight.check]);
  assert.deepEqual(base.measurement_diagram_state.points_state, []);
  assert.equal(measured.measurement_diagram.measurement_template_version_id, purchase.template_version_id);

  const { body: baseStarted } = await inspector.fetch(`${basePath}/start`, { revision: base.revision });
  const point = purchase.points[0];
  const reading = {
    item_key: point.point_id, component: "main", attempt: 1,
    status: "RECORDED", typed_value: 41, unit: point.unit, method: point.method_en, is_final: true,
  };
  const invalid = await inspector.fetch(`${basePath}/autosave`, {
    revision: baseStarted.revision, client_seq: 1, results: [reading],
  }, "POST", 422);
  assert.equal(invalid.body.error.code, "RESULT_INVALID");

  const noScale = await inspector.fetch(`${taskPath}/start`, { revision: measured.revision }, "POST", 409);
  assert.equal(noScale.body.error.code, "CALIBRATION_EXPIRED_OR_MISSING");
  // Represents a registered and calibrated device in the disposable test warehouse only.
  await pool.query(`INSERT INTO warehouse_devices
      (device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash,
       approval_status, calibration_due_at)
    VALUES ($1, $2, 'scale', 'warehouse_owned', $3, 'approved', now() + interval '1 day')`,
    [`TEST-M05-${randomUUID()}`, warehouse.id, sha256(randomUUID())]);
  const { body: started } = await inspector.fetch(`${taskPath}/start`, { revision: measured.revision });
  const badUnit = await inspector.fetch(`${taskPath}/autosave`, { revision: started.revision, client_seq: 1,
    results: [{ ...reading, item_key: weight.check.key, method: weight.check.method, unit: "g/m²" }],
  }, "POST", 422);
  assert.equal(badUnit.body.error.code, "RESULT_INVALID");
  const colorCheck = measured.content.checks.find((check: any) => check.key === scopedVisualKeys[0]);
  const colorConditions = { lighting: "Studio softbox", background: "Neutral gray", exposure: "Locked", white_balance: "Locked" };
  const colorObservation = { item_key: colorCheck.key, component: "main", attempt: 1, status: "RECORDED",
    typed_value: "The left and right panels appear uniformly blue.", method: colorCheck.method, is_final: true };
  const missingConditions = await inspector.fetch(`${taskPath}/autosave`, {
    revision: started.revision, client_seq: 1, results: [colorObservation],
  }, "POST", 422);
  assert.equal(missingConditions.body.error.code, "RESULT_INVALID");
  const { body: savedReading } = await inspector.fetch(`${taskPath}/autosave`, {
    revision: started.revision, client_seq: 1, results: [reading, { ...colorObservation, details: { color_conditions: colorConditions } }],
  });
  const { body: incomplete } = await inspector.fetch(`${taskPath}/completeness`);
  assert(boughtIds.slice(1).every((id: string) => incomplete.missing.some((entry: any) => entry.code === id)));
  assert(incomplete.missing.some((entry: any) => entry.code === point.point_id && entry.kind === "photo"));
  assert(incomplete.missing.some((entry: any) => entry.code === colorCheck.key && entry.kind === "photo"));
  assert(incomplete.missing.some((entry: any) => entry.code === scopedVisualKeys[1] && entry.kind === "observation"));
  await inspector.fetch(`${taskPath}/submit`, { revision: savedReading.task.revision }, "POST", 409);
  const rejectedReport = await inspector.fetch("/staff/reports/business/freeze", {
    order_line_id: planScope.order_line_id, compiled_batch_id: firstCompiled.compiled_batch.id,
    report_kind: "product_inspection",
  }, "POST", 422);
  assert.equal(rejectedReport.body.error.code, "REPORT_FACTS_INCOMPLETE");

  const { rows: [fixtureActor] } = await pool.query(
    "SELECT user_id FROM user_emails WHERE normalized_email = 'inspector@qcw.test'",
  );
  const sourceDigests=new Map<string,string>();
  async function addEvidenceFixture(
    component: string, shotCode?: string,
    scope = { order: payment.order_id, item: itemId, task: measured.id },
  ) {
    const media = randomUUID();
    const source=await reportPhoto(media);
    sourceDigests.set(media,source.digest);
    await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[`test-scope/${media}.jpg`,source.bytes]);
    await pool.query(
      `INSERT INTO media_assets
         (id, org_id, order_id, item_id, task_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by, component, shot_code)
       VALUES ($1, $2, $3, $4, $5, 'shot', $6, 'image/jpeg', $11, $7, 'ready', $8, $9, $10)`,
      [media, customerA.orgId, scope.order, scope.item, scope.task, `test-scope/${media}.jpg`,
        source.digest, fixtureActor.user_id, component, shotCode ?? null, source.bytes.length],
    );
    return media;
  }
  const wrongItemPhoto = await addEvidenceFixture("main", undefined, { order: payment.order_id, item: baseTask.item_id, task: measured.id });
  const wrongEvidence = await inspector.fetch(`${taskPath}/autosave`, {
    revision: savedReading.task.revision, client_seq: 2,
    results: [{ ...colorObservation, details: { color_conditions: colorConditions }, evidence_ids: [wrongItemPhoto] }],
  }, "POST", 422);
  assert.equal(wrongEvidence.body.error.code, "EVIDENCE_MISMATCH");
  const allReadings = [];
  for (const check of measured.content.checks) {
    const component = check.component ?? "main";
    const evidence = check.evidence ? await addEvidenceFixture(component) : undefined;
    const attempts = check.type === "number" ? (measured.content.measurement_policy?.attempts ?? 1) : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      allReadings.push({
        item_key: check.key, component, attempt, status: "RECORDED", method: check.method,
        typed_value: check.type === "number" ? 41 : check.type === "boolean" ? true : "Fixture observation",
        ...(check.unit ? { unit: check.unit } : {}),
        ...(evidence && attempt === 1 ? { evidence_ids: [evidence] } : {}),
        ...(check.visual_input === "color_conditions" ? { details: { color_conditions: colorConditions } } : {}),
        ...(check.visual_input === "label_transcription" ? { details: { label_transcription: { status: "readable", text: "100% cotton" } } } : {}),
        is_final: attempt === attempts,
      });
    }
  }
  for (const shot of measured.content.shots) {
    if (shot.required) await addEvidenceFixture(shot.component ?? "main", shot.code);
  }
  const { body: saved } = await inspector.fetch(`${taskPath}/autosave`, {
    revision: savedReading.task.revision, client_seq: 2, results: allReadings,
  });
  const { body: complete } = await inspector.fetch(`${taskPath}/completeness`);
  assert(complete.ok, JSON.stringify(complete.missing));
  await inspector.fetch(`${taskPath}/submit`, { revision: saved.task.revision });
  const { body: frozen } = await inspector.fetch("/staff/reports/business/freeze", {
    order_line_id: planScope.order_line_id, compiled_batch_id: firstCompiled.compiled_batch.id,
    report_kind: "product_inspection",
  }, "POST", 201);
  const reportFacts = frozen.fact_version.facts;
  assert.deepEqual(reportFacts.visual_observations.map((row: any) => row.check_key).sort(), [...scopedVisualKeys].sort());
  assert.equal(reportFacts.visual_observations.find((row: any) => row.check_key === scopedVisualKeys[2]).label_transcription.text, "100% cotton");
  assert.equal(new Set(reportFacts.visual_observations.flatMap((row: any) => row.photos.map((photo: any) => photo.evidence_id))).size, 3);
  assert(reportFacts.visual_observations.every((row: any) => row.photos.every((photo: any) => photo.original_sha256 === sourceDigests.get(photo.evidence_id))));
  assert.equal(reportFacts.tasks[0].weighing_execution.unit, "g");
  assert.equal(reportFacts.inspection_results.find((result: any) => result.item_key === weight.check.key).point_label_zh, "整件重量");
  assert.deepEqual(reportFacts.tasks[0].measurement_scope.point_ids, boughtIds);
  assert.equal(reportFacts.tasks[0].measurement_scope.template_version_id, purchase.template_version_id);
  const measurements = reportFacts.inspection_results.filter((result: any) => boughtIds.includes(result.item_key));
  assert.equal(measurements.length, 5);
  assert(measurements.every((result: any) => result.typed_value === 41 && result.status === "RECORDED" && result.point_label_zh));
  const { getDefaultReportTemplateSpecs } = await import("../packages/core/report-templates");
  const { buildCanonicalRenderDocument, prepareReportIllustrations, renderReportHtml, renderReportPdf } = await import("../packages/core/report-renderer");
  const template = getDefaultReportTemplateSpecs().find(spec => spec.template_kind === "product_inspection")!;
  const format = { ...template, version_id: randomUUID(), version_no: 1,
    semantic_version: "isolated-variant-measurement", config_hash: sha256("isolated-variant-measurement") };
  for (const locale of ["zh-CN", "en-US"] as const) {
    const { document, source_document_hash } = buildCanonicalRenderDocument({
      template: format,
      locale, facts: reportFacts, factVersionId: frozen.fact_version.id, factVersion: 1,
      factHash: frozen.fact_version.fact_hash,
    });
    const label = locale === "zh-CN" ? "肩宽" : "Shoulder Width";
    const weightLabel = locale === "zh-CN" ? "整件重量" : "Finished garment weight";
    const illustrations=await prepareReportIllustrations(document,reportFacts);
    assert((document.diagrams??[]).length>0 && illustrations.has("diagram:0"));
    const rendered = renderReportHtml(document, source_document_hash,illustrations).html;
    assert(rendered.includes("data:image/png;base64,") && rendered.includes("data:image/jpeg;base64,"));
    assert(rendered.includes(label));
    assert(rendered.includes(weightLabel));
    assert(rendered.includes("100% cotton") && rendered.includes(reportFacts.visual_observations[0].photos[0].original_sha256));
    const { bytes } = await renderReportPdf(document, source_document_hash,illustrations);
    if(process.env.QCW_CAPTURE_REPORT_FIXTURES==="1"){
      const {mkdirSync,writeFileSync}=await import("node:fs");
      mkdirSync(".next/qc-report-review",{recursive:true});
      writeFileSync(`.next/qc-report-review/measurement-${locale}.pdf`,bytes);
      writeFileSync(`.next/qc-report-review/measurement-${locale}.html`,rendered);
    }
    const pdfText = await extractPdfText(bytes, " ");
    assert(pdfText.includes(label));
    assert(pdfText.includes(weightLabel));
    assert(pdfText.includes("100% cotton"));
  }
  const {sha256Canonical} = await import("../packages/core/report-facts");
  const assignedPackaging = structuredClone(reportFacts);
  assignedPackaging.tasks[0].compiled_modules.push("M08");
  const packagingReport = buildCanonicalRenderDocument({
    template: format, locale: "en-US", facts: assignedPackaging,
    factVersionId: frozen.fact_version.id, factVersion: 1,
    factHash: sha256Canonical(assignedPackaging), isTestSample: true,
  });
  await assert.rejects(prepareReportIllustrations(packagingReport.document,reportFacts),
    {code:"REPORT_QA_DRIFT_DETECTED"});
  const packagingImages = await prepareReportIllustrations(packagingReport.document,assignedPackaging);
  const packagingHtml = renderReportHtml(packagingReport.document, packagingReport.source_document_hash,packagingImages).html;
  assert(packagingImages.has("diagram:0") && packagingHtml.includes("data:image/png;base64,"));
  assert(packagingHtml.includes("No packaging check results are recorded in this report."));
  assert(!packagingHtml.includes("verification completed per commissioned scope"));

  const { body: cutter } = await adminClient.fetch("/staff/admin/capabilities", {
    code: "fabric_gsm_cutter", method: "Isolated cutter capability fixture",
  }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/capabilities/${cutter.id}/approve`, {}, "POST", 200);
  const { body: { cart: fabricCart } } = await customer.fetch("/me/commerce/carts", {}, "POST", 201);
  await customer.fetch(`/me/commerce/carts/${fabricCart.id}/service-groups`, {
    service_type: "inspection", catalog_product_type_id: tShirtId, preset: "custom",
    purchased_base_inspection_qty: 1, expected_inbound_qty: 1, customer_authorized_destructive: true,
    module_coverages: [{ ...gsmModule, pricing_snapshot: { option_code: "fabric_gsm_destructive" } }],
  }, "POST", 201);
  const { body: fabricPayment } = await customer.fetch(`/cart/${fabricCart.id}/pay`, paymentRequest);
  const fabricScope = fabricPayment.commercial_snapshot.groups[0].weighing_execution;
  assert.equal(fabricScope.check.key, "fabric_gsm");
  assert.equal(fabricScope.check.unit, "g/m²");
  assert.equal(fabricScope.customer_authorized_destructive, true);
  await customer.fetch(`/checkout/demo/${fabricPayment.attempt_id}`, {});
  const { rows: [fabricLine] } = await pool.query("SELECT id FROM order_lines WHERE order_id=$1", [fabricPayment.order_id]);
  const fabricItem = await insertWarehouseItem(customerA.orgId, customerA.userId, `S-${randomUUID().slice(0, 6)}`);
  const { rows: [fabricParcel] } = await pool.query(`UPDATE packages SET warehouse_id=$2
    WHERE id=(SELECT package_id FROM warehouse_items WHERE id=$1) RETURNING id, revision`, [fabricItem, warehouse.id]);
  await receiver.fetch(`/staff/packages/${fabricParcel.id}/identify`, {
    ...identify, revision: Number(fabricParcel.revision), item_ids: [fabricItem], order_line_id: fabricLine.id,
  });
  const { body: fabricBatch } = await receiver.fetch("/staff/sampling-plans/lock", {
    ...planScope, order_id: fabricPayment.order_id, order_line_id: fabricLine.id,
  }, "POST", 201);
  const { body: fabricTasks } = await receiver.fetch(`/staff/sampling-plans/${fabricBatch.plan.id}/compile`, { warehouse_id: warehouse.id });
  const fabricTask = fabricTasks.tasks[0];
  const fabricPath = `/staff/inspection-tasks/${fabricTask.id}`;
  const { body: fabricDetail } = await inspector.fetch(fabricPath);
  assert.deepEqual(fabricDetail.content.checks.filter((check: any) => check.type === "number"), [fabricScope.check]);
  const noFabricEquipment = await inspector.fetch(`${fabricPath}/start`, { revision: fabricDetail.revision }, "POST", 409);
  assert.equal(noFabricEquipment.body.error.code, "CALIBRATION_EXPIRED_OR_MISSING");
  // The approved test station represents the scale paired with a cutter, without physically cutting inventory.
  await pool.query("UPDATE warehouse_devices SET capability_tags = array['fabric_gsm_cutter'] WHERE warehouse_id=$1", [warehouse.id]);
  const { body: openedFabricTask } = await inspector.fetch(`${fabricPath}/start`, { revision: fabricDetail.revision });
  const fixtureReadings = [];
  const evidenceScope = { order: fabricPayment.order_id, item: fabricItem, task: fabricTask.id };
  for (const check of fabricDetail.content.checks) {
    const component = check.component ?? "main";
    const evidence = check.evidence ? await addEvidenceFixture(component, undefined, evidenceScope) : undefined;
    const attempts = check.type === "number" ? (fabricDetail.content.measurement_policy?.attempts ?? 1) : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      fixtureReadings.push({
        item_key: check.key, component, attempt, status: "RECORDED", method: check.method,
        typed_value: check.type === "number" ? 180 : check.type === "boolean" ? true : "Fixture observation",
        ...(check.unit ? { unit: check.unit } : {}),
        ...(evidence && attempt === 1 ? { evidence_ids: [evidence] } : {}),
        is_final: attempt === attempts,
      });
    }
  }
  for (const shot of fabricDetail.content.shots) {
    if (shot.required) await addEvidenceFixture(shot.component ?? "main", shot.code, evidenceScope);
  }
  const { body: savedFabric } = await inspector.fetch(`${fabricPath}/autosave`, {
    revision: openedFabricTask.revision, client_seq: 1, results: fixtureReadings,
  });
  await inspector.fetch(`${fabricPath}/submit`, { revision: savedFabric.task.revision });
  const { body: frozenFabric } = await inspector.fetch("/staff/reports/business/freeze", {
    order_line_id: fabricLine.id, compiled_batch_id: fabricTasks.compiled_batch.id, report_kind: "product_inspection",
  }, "POST", 201);
  const fabricFacts = frozenFabric.fact_version.facts;
  assert.equal(fabricFacts.tasks[0].weighing_execution.option_code, "fabric_gsm_destructive");
  const unitResults = fabricFacts.inspection_results.filter((result: any) => result.weighing);
  assert.deepEqual(unitResults.map((result: any) => [result.item_key, result.unit, result.typed_value, result.point_label_zh]), [
    ["fabric_gsm", "g/m²", 180, "面料克重（GSM）"],
  ]);
  for (const locale of ["zh-CN", "en-US"] as const) {
    const { document, source_document_hash } = buildCanonicalRenderDocument({
      template: format, locale, facts: fabricFacts, factVersionId: frozenFabric.fact_version.id, factVersion: 1,
      factHash: frozenFabric.fact_version.fact_hash, isTestSample: true,
    });
    const label = locale === "zh-CN" ? "面料克重（GSM）" : "Fabric mass per unit area (GSM)";
    const page = renderReportHtml(document, source_document_hash).html;
    assert(page.includes(label) && page.includes("g/m²"));
  }
});

test("M06 and M07 enforce purchased test groups, per-item options and original evidence", async () => {
  // The preceding case uses the same disposable staff and customer fixtures.
  await pool.query("DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])", [
    [customerA.email, "receiving@qcw.test", "inspector@qcw.test"],
  ]);
  const customer = new Client();
  const receiver = new Client();
  const inspector = new Client();
  await customer.loginWithMfa(customerA.email);
  await receiver.loginWithMfa("receiving@qcw.test");
  await inspector.loginWithMfa("inspector@qcw.test");
  const { rows: [polo] } = await pool.query("SELECT id FROM catalog_product_types WHERE code = 'polo_shirt'");
  const { body: { cart } } = await customer.fetch("/me/commerce/carts", {}, "POST", 201);
  function coverage(module_code: string, option_code: string, coverage_qty: number) {
    return { module_code, coverage_qty, overlap_mode: "allow_overlap", pricing_snapshot: { option_code } };
  }
  const grouped = coverage("M06", "standard", 3);
  const invalidPercentage = await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`, {
    service_type: "inspection", catalog_product_type_id: polo.id, preset: "custom", structure_answers: { has_buttons: true },
    purchased_base_inspection_qty: 2, expected_inbound_qty: 2,
    module_coverages: [{ ...grouped, pricing_snapshot: { ...grouped.pricing_snapshot, coverage_mode: "percentage", coverage_pct: 50 } }],
  }, "POST", 422);
  assert.equal(invalidPercentage.body.error.code, "INVALID_COVERAGE");
  for (const modules of [[grouped, coverage("M07", "label_verification", 1)],
    [coverage("M06", "trim_item", 1), coverage("M07", "print_embroidery", 1)]]) {
    await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`, {
      service_type: "inspection", catalog_product_type_id: polo.id, preset: "custom",
      structure_answers: { has_buttons: true }, purchased_base_inspection_qty: 2, expected_inbound_qty: 2,
      module_coverages: modules,
    }, "POST", 201);
  }
  const { body: payment } = await customer.fetch(`/cart/${cart.id}/pay`, {
    channel: "stripe", acknowledgements: {
      terms_accepted: true, scope_limitations_accepted: true, storage_policy_accepted: true, no_aql_certification_accepted: true,
    },
  });
  const groupQuote = payment.commercial_snapshot.groups.find((group: any) =>
    group.visual_inspections.some((scope: any) => scope.billing_unit === "per_test_group"));
  assert.equal(groupQuote.visual_inspections.find((scope: any) => scope.module_code === "M06").purchased_quantity, 3);
  assert.equal(groupQuote.line_items.find((row: any) => row.module_code === "M06").billing_unit, "per_test_group");
  assert.equal(groupQuote.line_items.find((row: any) => row.module_code === "M06").amount_cents, 1500);
  await customer.fetch(`/checkout/demo/${payment.attempt_id}`, {});
  const { rows: lines } = await pool.query("SELECT id, attributes FROM order_lines WHERE order_id=$1", [payment.order_id]);
  assert.equal(lines.length, 2);
  const groupLine = lines.find(line => line.attributes.service_group_id === groupQuote.group_id);
  const pieceLine = lines.find(line => line.id !== groupLine.id);

  async function receiveAndCompile(lineId: string, firstArrival = false) {
    const item = await insertWarehouseItem(customerA.orgId, customerA.userId, `S-${randomUUID().slice(0, 6)}`);
    const { rows: [parcel] } = await pool.query(
      "SELECT p.id, p.revision FROM packages p JOIN warehouse_items w ON w.package_id=p.id WHERE w.id=$1", [item]);
    await receiver.fetch(`/staff/packages/${parcel.id}/identify`, {
      revision: Number(parcel.revision), mode: "same_scope_batch", item_ids: [item], order_line_id: lineId,
      auto_create_print_job: false, require_label_readback: false,
    });
    const { body: locked } = await receiver.fetch("/staff/sampling-plans/lock", {
      order_id: payment.order_id, order_line_id: lineId, selection_method: "full", allow_partial_batch: true,
    }, "POST", 201);
    const { body: compiled } = firstArrival
      ? await compileFirstPartialBatch(customer, receiver, payment.order_id, locked.plan.id)
      : await receiver.fetch(`/staff/sampling-plans/${locked.plan.id}/compile`, {});
    assert.equal(compiled.tasks.length, 1);
    const path = `/staff/inspection-tasks/${compiled.tasks[0].id}`;
    const { body: detail } = await inspector.fetch(path);
    return { lineId, item, path, detail, batch: compiled.compiled_batch.id };
  }

  const representative = await receiveAndCompile(groupLine.id, true);
  assert.deepEqual(representative.detail.functional_test_groups, [1, 2, 3]);
  const groupChecks = representative.detail.content.checks.filter((check: any) => check.visual_input === "functional_test");
  assert.deepEqual(groupChecks.map((check: any) => check.functional_test_group), [1, 2, 3]);
  assert(representative.detail.content.checks.some((check: any) => check.key === "CHK_M07_ALL_LABELS_BARCODES"));
  const later = await receiveAndCompile(groupLine.id);
  assert.deepEqual(later.detail.compiled_modules, ["base_inspection"]);
  assert(!later.detail.content.checks.some((check: any) => check.limit_en));
  const perPiece = await receiveAndCompile(pieceLine.id);
  assert.deepEqual(perPiece.detail.functional_test_groups, []);
  assert.deepEqual(perPiece.detail.content.checks.filter((check: any) => check.limit_en).map((check: any) => check.key),
    ["CHK_M06_TRIM_PER_PIECE", "CHK_M07_PRINT_EMBROIDERY_SPEC"]);

  const { body: started } = await inspector.fetch(`${representative.path}/start`, { revision: representative.detail.revision });
  const first = groupChecks[0];
  const observation = { item_key: first.key, component: "main", attempt: 1, status: "RECORDED", is_final: true,
    method: first.method, typed_value: "The placket buttons opened and closed across the observed cycles." };
  const short = await inspector.fetch(`${representative.path}/autosave`, { revision: started.revision, client_seq: 1,
    results: [{ ...observation, details: { functional_test: { tested_components: "Placket buttons", cycles: first.minimum_cycles - 1 } } }],
  }, "POST", 422);
  assert.equal(short.body.error.code, "RESULT_INVALID");
  const { body: savedOne } = await inspector.fetch(`${representative.path}/autosave`, { revision: started.revision, client_seq: 1,
    results: [{ ...observation, details: { functional_test: { tested_components: "Placket buttons", cycles: first.minimum_cycles } } }],
  });
  const { body: incomplete } = await inspector.fetch(`${representative.path}/completeness`);
  assert(incomplete.missing.some((entry: any) => entry.kind === "photo" && entry.code === first.key));
  assert(incomplete.missing.some((entry: any) => entry.kind === "observation" && entry.code === groupChecks[1].key));
  await inspector.fetch(`${representative.path}/submit`, { revision: savedOne.task.revision }, "POST", 409);
  await inspector.fetch("/staff/reports/business/freeze", {
    order_line_id: representative.lineId, compiled_batch_id: representative.batch, report_kind: "product_inspection",
  }, "POST", 422);

  const { rows: [u] } = await pool.query("SELECT user_id FROM user_emails WHERE normalized_email='inspector@qcw.test'");
  async function finish(scope: typeof representative, revision: number, seq: number) {
    async function photo(component: string, shot?: string) {
      const id = randomUUID();
      await pool.query(`INSERT INTO media_assets (id,org_id,order_id,item_id,task_id,kind,object_key,mime,size_bytes,sha256,status,uploaded_by,component,shot_code)
        VALUES ($1,$2,$3,$4,$5,'shot',$6,'image/jpeg',1024,$7,'ready',$8,$9,$10)`,
      [id, customerA.orgId, payment.order_id, scope.item, scope.detail.id, `m06-m07-test/${id}.jpg`, sha256(id), u.user_id, component, shot ?? null]);
      return id;
    }
    const results = [];
    for (const check of scope.detail.content.checks) {
      const component = check.component ?? "main";
      results.push({ item_key: check.key, component, attempt: 1, status: "RECORDED", method: check.method,
        typed_value: check.type === "boolean" ? true : "Details observed on the test item.", is_final: true,
        ...(check.evidence ? { evidence_ids: [await photo(component)] } : {}),
        ...(check.visual_input === "functional_test" ? { details: { functional_test: { tested_components: "Placket buttons", cycles: check.minimum_cycles } } } : {}),
        ...(check.visual_input === "label_transcription" ? { details: { label_transcription: { status: "readable", text: "Care label and barcode 123456" } } } : {}),
      });
    }
    for (const shot of scope.detail.content.shots) {
      if (shot.required) await photo(shot.component ?? "main", shot.code);
    }
    const { body: saved } = await inspector.fetch(`${scope.path}/autosave`, { revision, client_seq: seq, results });
    await inspector.fetch(`${scope.path}/submit`, { revision: saved.task.revision });
    const { body: frozen } = await inspector.fetch("/staff/reports/business/freeze", {
      order_line_id: scope.lineId, compiled_batch_id: scope.batch, report_kind: "product_inspection",
    }, "POST", 201);
    return frozen.fact_version.facts;
  }
  const facts = await finish(representative, savedOne.task.revision, 2);
  assert.deepEqual(facts.visual_observations.filter((row: any) => row.module_code === "M06").map((row: any) => row.functional_test_group), [1, 2, 3]);
  assert(facts.visual_observations.every((row: any) => row.photos.length === 1 && row.photos[0].original_sha256 === sha256(row.photos[0].evidence_id)));
  assert.equal(facts.visual_observations.find((row: any) => row.module_code === "M07").label_transcription.text, "Care label and barcode 123456");
  const { body: openedPiece } = await inspector.fetch(`${perPiece.path}/start`, { revision: perPiece.detail.revision });
  const pieceFacts = await finish(perPiece, openedPiece.revision, 1);
  assert.deepEqual(pieceFacts.visual_observations.map((row: any) => [row.option_code, row.billing_unit]),
    [["trim_item", "per_piece"], ["print_embroidery", "per_piece"]]);
  const { getDefaultReportTemplateSpecs } = await import("../packages/core/report-templates");
  const { buildCanonicalRenderDocument, renderReportHtml, renderReportPdf } = await import("../packages/core/report-renderer");
  const template = getDefaultReportTemplateSpecs().find(spec => spec.template_kind === "product_inspection")!;
  for (const locale of ["zh-CN", "en-US"] as const) {
    const canonical = buildCanonicalRenderDocument({
      template: { ...template, version_id: randomUUID(), version_no: 1,
        semantic_version: "isolated-functional-groups", config_hash: sha256("isolated-functional-groups") },
      locale, facts, factVersionId: randomUUID(), factVersion: 1, factHash: sha256(JSON.stringify(facts)), isTestSample: true,
    });
    const groupText = locale === "zh-CN" ? "测试组 2／3" : "Test group 2/3";
    assert(renderReportHtml(canonical.document, canonical.source_document_hash).html.includes(groupText));
    const { bytes } = await renderReportPdf(canonical.document, canonical.source_document_hash);
    const pdfText = await extractPdfText(bytes, " ");
    assert(pdfText.includes(groupText));
  }
});

test("M08 freezes per-item and per-carton purchases and requires subject-specific evidence", async () => {
  await pool.query("DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])",
    [[customerA.email, "receiving@qcw.test", "inspector@qcw.test"]]);
  const customer = new Client();
  const receiver = new Client();
  const inspector = new Client();
  await customer.loginWithMfa(customerA.email);
  await receiver.loginWithMfa("receiving@qcw.test");
  await inspector.loginWithMfa("inspector@qcw.test");
  const { rows: [polo] } = await pool.query("SELECT id FROM catalog_product_types WHERE code='polo_shirt'");
  const { rows: [operator] } = await pool.query("SELECT user_id FROM user_emails WHERE normalized_email='inspector@qcw.test'");

  async function purchase(option: "outer_carton" | "piece_packaging", qty: number) {
    const { body: { cart } } = await customer.fetch("/me/commerce/carts", {}, "POST", 201);
    const group = {
      service_type: "inspection", catalog_product_type_id: polo.id, preset: "custom",
      structure_answers: { has_buttons: true }, purchased_base_inspection_qty: 1, expected_inbound_qty: 1,
    };
    const coverage = { module_code: "M08", coverage_qty: qty, overlap_mode: "allow_overlap", pricing_snapshot: { option_code: option } };
    if (option === "outer_carton") {
      const bad = await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`, { ...group,
        module_coverages: [{ ...coverage, pricing_snapshot: { option_code: option, coverage_mode: "percentage", coverage_pct: 50 } }],
      }, "POST", 422);
      assert.equal(bad.body.error.code, "INVALID_COVERAGE");
    }
    await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`, { ...group, module_coverages: [coverage] }, "POST", 201);
    const { body: payment } = await customer.fetch(`/cart/${cart.id}/pay`, { channel: "stripe", acknowledgements: {
      terms_accepted: true, scope_limitations_accepted: true, storage_policy_accepted: true, no_aql_certification_accepted: true,
    } });
    const purchaseScope = payment.commercial_snapshot.groups[0].visual_inspections[0];
    assert.equal(purchaseScope.billing_unit, option === "outer_carton" ? "per_carton" : "per_piece");
    assert.equal(purchaseScope.purchased_quantity, qty);
    await customer.fetch(`/checkout/demo/${payment.attempt_id}`, {});
    const { rows: [line] } = await pool.query("SELECT id,options FROM order_lines WHERE order_id=$1", [payment.order_id]);
    return { orderId: payment.order_id, lineId: line.id, groupId: line.options.service_group_id };
  }

  async function receive(org: string, groupId?: string) {
    const code = `S-${randomUUID().slice(0, 6).toUpperCase()}`;
    const item = await insertWarehouseItem(org, customerA.userId, code);
    if (groupId) await pool.query("UPDATE warehouse_items SET service_group_id=$2 WHERE id=$1", [item, groupId]);
    const { rows: [parcel] } = await pool.query("SELECT p.* FROM packages p JOIN warehouse_items w ON w.package_id=p.id WHERE w.id=$1", [item]);
    return { item, code, parcel };
  }

  async function compile(line: Awaited<ReturnType<typeof purchase>>, receipt: Awaited<ReturnType<typeof receive>>) {
    await receiver.fetch(`/staff/packages/${receipt.parcel.id}/identify`, {
      revision: receipt.parcel.revision, mode: "same_scope_batch", item_ids: [receipt.item], order_line_id: line.lineId,
      auto_create_print_job: false, require_label_readback: false,
    });
    const { body: { plan } } = await receiver.fetch("/staff/sampling-plans/lock", {
      order_id: line.orderId, order_line_id: line.lineId, selection_method: "designated_samples",
      designated_item_ids: [receipt.item], allow_partial_batch: true,
    }, "POST", 201);
    const { body: compiled } = await receiver.fetch(`/staff/sampling-plans/${plan.id}/compile`, {});
    assert.equal(compiled.tasks.length, 1);
    return { taskId: compiled.tasks[0].id, batchId: compiled.compiled_batch.id };
  }

  const outer = await purchase("outer_carton", 2);
  const {rows:[savedOuter]}=await pool.query("SELECT attributes FROM order_lines WHERE id=$1",[outer.lineId]);
  const frozenCarton=savedOuter.attributes.module_coverages.find((entry:{module_code:string})=>entry.module_code==="M08");
  assert.equal(frozenCarton.billing_unit,"per_carton");
  assert(!savedOuter.attributes.module_coverages.some((entry:{variant_allocations?:unknown})=>entry.variant_allocations));
  const first = await receive(customerA.orgId, outer.groupId);
  const second = await receive(customerA.orgId, outer.groupId);
  const extra = await receive(customerA.orgId, outer.groupId);
  const unrelated = await receive(customerA.orgId);
  const foreign = await receive(customerB.orgId);
  const register = (id: string, status = 201, confirm: boolean = true) => receiver.fetch("/staff/sampling-plans/carton-tasks",
    { order_line_id: outer.lineId, package_id: id, confirm_outer_carton: confirm }, "POST", status);
  await register(first.parcel.id, 422, false);
  for (const receipt of [foreign, unrelated]) {
    assert.equal((await register(receipt.parcel.id, 409)).body.error.code, "CARTON_SCOPE_MISMATCH");
  }
  const [{ body: firstTask }, { body: repeated }] = await Promise.all([
    register(first.parcel.id), register(first.parcel.id),
  ]);
  assert.equal(repeated.id, firstTask.id);
  const { body: located } = await inspector.fetch(`/staff/inspection-tasks/lookup?code=${first.parcel.code}`);
  assert.equal(located.task_id, firstTask.id);
  const { body: secondTask } = await register(second.parcel.id);
  assert.equal((await register(extra.parcel.id, 409)).body.error.code, "CARTON_SCOPE_EXHAUSTED");

  const piece = await purchase("piece_packaging", 1);
  const garment = await receive(customerA.orgId);
  const baseWork = await compile(outer, first);
  const pieceWork = await compile(piece, garment);
  const freeze = (lineId: string, expected: number, batchId?: string) => inspector.fetch("/staff/reports/business/freeze",
    { order_line_id: lineId, report_kind: "product_inspection", ...(batchId ? { compiled_batch_id: batchId } : {}) }, "POST", expected);

  async function open(taskId: string) {
    const path = `/staff/inspection-tasks/${taskId}`;
    const { body: detail } = await inspector.fetch(path);
    const { body: started } = await inspector.fetch(`${path}/start`, { revision: detail.revision });
    return { path, detail, revision: started.revision };
  }

  async function photo(work: Awaited<ReturnType<typeof open>>, refs: { item?: string; parcel?: string }, component = "main", shot?: string) {
    const id = randomUUID();
    await pool.query(`INSERT INTO media_assets(id,org_id,order_id,item_id,package_id,task_id,kind,object_key,mime,size_bytes,sha256,status,uploaded_by,component,shot_code)
      VALUES($1,$2,$3,$4,$5,$6,'shot',$7,'image/jpeg',1024,$8,'ready',$9,$10,$11)`,
    [id, customerA.orgId, work.detail.order_id, refs.item ?? null, refs.parcel ?? null, work.detail.id,
      `m08-test/${id}.jpg`, sha256(id), operator.user_id, component, shot ?? null]);
    return id;
  }

  function observation(check: any, details?: unknown, evidenceIds?: string[]) {
    return { item_key: check.key, component: check.component ?? "main", attempt: 1, method: check.method,
      status: "RECORDED", is_final: true, typed_value: check.type === "boolean" ? true : "Observed and recorded during the check.",
      ...(details ? { details } : {}), ...(evidenceIds ? { evidence_ids: evidenceIds } : {}) };
  }

  async function save(work: Awaited<ReturnType<typeof open>>, results: unknown[], expected = 200) {
    const response = await inspector.fetch(`${work.path}/results`, { revision: work.revision, results }, "PUT", expected);
    if (expected === 200) work.revision = response.body.revision;
    return response.body;
  }

  async function submit(work: Awaited<ReturnType<typeof open>>, status: number) {
    return inspector.fetch(`${work.path}/submit`, { revision: work.revision }, "POST", status);
  }

  async function productResults(work: Awaited<ReturnType<typeof open>>, item: string) {
    for (const shot of work.detail.content.shots) {
      if (shot.required) await photo(work, { item }, shot.component ?? "main", shot.code);
    }
    return Promise.all(work.detail.content.checks.filter((c: any) => !c.visual_input).map(async (check: any) =>
      observation(check, undefined, check.evidence ? [await photo(work, { item }, check.component ?? "main")] : undefined)));
  }

  const base = await open(baseWork.taskId);
  assert.equal(base.detail.item_id, first.item);
  assert.deepEqual(base.detail.compiled_modules, ["base_inspection"]);
  assert(!base.detail.content.checks.some((check: any) => check.key.startsWith("CHK_M08")));
  await save(base, await productResults(base, first.item));
  await submit(base, 200);
  await freeze(outer.lineId, 422);
  await freeze(outer.lineId, 422, baseWork.batchId);

  const firstWork = await open(firstTask.id);
  const secondWork = await open(secondTask.id);
  assert.equal(firstWork.detail.carton_code, first.parcel.code);
  assert.deepEqual(firstWork.detail.content.checks.map((check: any) => check.key), ["CHK_M08_MASTER_CARTON_CHECK"]);
  const cartonCheck = firstWork.detail.content.checks[0];
  const cartonResult = { carton_observation: { shipping_mark: "LOT-A", packed_quantity: 1, condition: "wet" } };
  await submit(firstWork, 409);
  assert.equal((await save(firstWork, [observation(cartonCheck, { carton_observation: { shipping_mark: "LOT-A" } })], 422)).error.code, "RESULT_INVALID");
  await save(firstWork, [observation(cartonCheck, cartonResult)]);
  await submit(firstWork, 409);
  const wrongPhoto = await photo(firstWork, { parcel: second.parcel.id });
  assert.equal((await save(firstWork, [observation(cartonCheck, cartonResult, [wrongPhoto])], 409)).error.code, "EVIDENCE_MISMATCH");
  const firstPhoto = await photo(firstWork, { parcel: first.parcel.id });
  await save(firstWork, [observation(cartonCheck, cartonResult, [firstPhoto])]);
  await submit(firstWork, 200);
  await freeze(outer.lineId, 422);
  const secondPhoto = await photo(secondWork, { parcel: second.parcel.id });
  await save(secondWork, [observation(cartonCheck, { carton_observation: { shipping_mark: "LOT-B", packed_quantity: 1, condition: "intact" } }, [secondPhoto])]);
  await submit(secondWork, 200);

  const individual = await open(pieceWork.taskId);
  const pieceCheck = individual.detail.content.checks.find((check: any) => check.visual_input === "piece_packaging");
  assert.equal(pieceCheck.key, "CHK_M08_PIECE_PACKAGING");
  const pieces = { piece_packaging: { folding: "Folded", protection: "Paper", polybag: "Vented", label: "SKU-1", accessories: "None observed" } };
  await save(individual, [...await productResults(individual, garment.item), observation(pieceCheck, pieces)]);
  await submit(individual, 409);
  const piecePhoto = await photo(individual, { item: garment.item });
  await save(individual, [observation(pieceCheck, pieces, [piecePhoto])]);
  await submit(individual, 200);

  const { body: outerReport } = await freeze(outer.lineId, 201);
  const outerFacts = outerReport.fact_version.facts;
  const expectedPhotos = new Map([[first.parcel.code, firstPhoto], [second.parcel.code, secondPhoto]]);
  assert.equal(outerFacts.sampling_disclosure.selected_for_inspection_qty, 1);
  assert.equal(outerFacts.visual_observations.length, 2);
  for (const entry of outerFacts.visual_observations) {
    const evidence = expectedPhotos.get(entry.carton_code);
    assert(evidence);
    assert.equal(entry.billing_unit, "per_carton");
    assert.deepEqual(entry.photos, [{ evidence_id: evidence, original_sha256: sha256(evidence) }]);
  }
  const { body: pieceReport } = await freeze(piece.lineId, 201, pieceWork.batchId);
  const pieceFacts = pieceReport.fact_version.facts;
  assert.equal(pieceFacts.visual_observations[0].billing_unit, "per_piece");
  assert.equal(pieceFacts.visual_observations[0].photos[0].original_sha256, sha256(piecePhoto));
  assert.deepEqual(pieceFacts.visual_observations[0].piece_packaging, pieces.piece_packaging);

  // Separate paid fixture: the historical shape must not change the live
  // carton or piece order used for the end-to-end result/report assertions.
  const historical = await purchase("outer_carton", 2);
  const historicalReceipt = await receive(customerA.orgId, historical.groupId);
  const historicalUpdate=await pool.query(
    "UPDATE order_lines SET attributes=attributes-'weighing_execution' WHERE id=$1 AND attributes ? 'weighing_execution'",
    [historical.lineId],
  );
  assert.equal(historicalUpdate.rowCount,1);
  await receiver.fetch(`/staff/packages/${historicalReceipt.parcel.id}/identify`, {
    revision: historicalReceipt.parcel.revision, mode:"same_scope_batch", item_ids:[historicalReceipt.item],
    order_line_id:historical.lineId, auto_create_print_job:false, require_label_readback:false,
  });
  const {body:context}=await receiver.fetch(`/staff/sampling-plans/context?package_id=${historicalReceipt.parcel.id}`);
  const inspectedLine=context.lines.find((entry:{order_line_id:string})=>entry.order_line_id===historical.lineId);
  assert(inspectedLine,"The assigned parcel must expose its paid historical scope.");
  const coverage=inspectedLine.module_coverages.find((entry:{module_code:string})=>entry.module_code==="M08");
  assert.equal(coverage?.billing_unit,"per_carton");
  assert.equal(coverage.coverage_qty,2);
  const {body: historicalTask}=await receiver.fetch("/staff/sampling-plans/carton-tasks", {
    order_line_id:historical.lineId, package_id:historicalReceipt.parcel.id, confirm_outer_carton:true,
  }, "POST", 201);
  const historicalWork=await open(historicalTask.id);
  assert.equal(historicalWork.detail.carton_code,historicalReceipt.parcel.code);
  assert.deepEqual(historicalWork.detail.content.checks.map((check:any)=>check.key),["CHK_M08_MASTER_CARTON_CHECK"]);
  const historicalPhoto=await photo(historicalWork,{parcel:historicalReceipt.parcel.id});
  await save(historicalWork,[observation(historicalWork.detail.content.checks[0],cartonResult,[historicalPhoto])]);
  await submit(historicalWork,200);

  const { getDefaultReportTemplateSpecs } = await import("../packages/core/report-templates");
  const { buildCanonicalRenderDocument, renderReportHtml } = await import("../packages/core/report-renderer");
  const template = getDefaultReportTemplateSpecs().find(spec => spec.template_kind === "product_inspection")!;
  for (const locale of ["zh-CN", "en-US"] as const) {
    const render = (facts: any) => {
      const { document, source_document_hash } = buildCanonicalRenderDocument({
        template: { ...template, version_id: randomUUID(), version_no: 1, semantic_version: "m08-test", config_hash: sha256("m08-test") },
        locale, facts, factVersionId: randomUUID(), factVersion: 1, factHash: sha256(JSON.stringify(facts)), isTestSample: true,
      });
      return renderReportHtml(document, source_document_hash).html;
    };
    const outerHtml = render(outerFacts);
    assert(outerHtml.includes(first.parcel.code) && outerHtml.includes(second.parcel.code) && outerHtml.includes("LOT-A"));
    const pieceHtml = render(pieceFacts);
    assert(pieceHtml.includes(garment.code) && pieceHtml.includes("SKU-1"));
  }
});

test("M09 purchases close only with distinct photo originals on the selected physical item", async () => {
  await pool.query("DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])",
    [[customerA.email, "receiving@qcw.test", "inspector@qcw.test"]]);
  const customer = new Client();
  const receiver = new Client();
  const inspector = new Client();
  await customer.loginWithMfa(customerA.email);
  await receiver.loginWithMfa("receiving@qcw.test");
  await inspector.loginWithMfa("inspector@qcw.test");
  const { body: { cart } } = await customer.fetch("/me/commerce/carts", {}, "POST", 201);
  const { rows: [polo] } = await pool.query("SELECT id FROM catalog_product_types WHERE code='polo_shirt'");
  const group = {
    service_type:"inspection", catalog_product_type_id:polo.id, preset:"custom", structure_answers:{has_buttons:true},
    purchased_base_inspection_qty:1, expected_inbound_qty:1,
  };
  const planRequests = [
    {subject:"left_side"}, {subject:"right_side"}, {subject:"interior"},
    {subject:"collar",detail:"Show the folded collar edge"}, {subject:"hem"},
  ];
  const configure = (photoRequests: unknown[], status: number, option = "extra_5_photos") =>
    customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`, {...group, module_coverages:[{
      module_code:"M09", coverage_qty:1, overlap_mode:"allow_overlap",
      pricing_snapshot:{option_code:option,photo_requests:photoRequests},
    }]}, "POST", status);
  assert.equal((await configure([{subject:"zipper"}],422,"detail_photo")).body.error.code,"COMMERCIAL_PHOTO_SCOPE_INVALID");
  assert.equal((await configure([{subject:"front_full"},...planRequests.slice(1)],422)).body.error.code,"COMMERCIAL_PHOTO_SCOPE_INVALID");
  await configure(planRequests,201);
  const { body: payment } = await customer.fetch(`/cart/${cart.id}/pay`, {channel:"stripe",acknowledgements:{
    terms_accepted:true, scope_limitations_accepted:true, storage_policy_accepted:true, no_aql_certification_accepted:true,
  }});
  assert.equal(payment.commercial_snapshot.groups[0].line_items.find((row:any) => row.module_code === "M09").amount_cents,500);
  await customer.fetch(`/checkout/demo/${payment.attempt_id}`,{});
  const { rows:[line] } = await pool.query("SELECT id,attributes FROM order_lines WHERE order_id=$1",[payment.order_id]);
  assert.deepEqual(line.attributes.commercial_photos.map((slot:any) => slot.subject),planRequests.map(slot => slot.subject));
  const id = await insertWarehouseItem(customerA.orgId,customerA.userId,`S-${randomUUID().slice(0,6).toUpperCase()}`);
  const { rows:[parcel] } = await pool.query("SELECT p.* FROM packages p JOIN warehouse_items w ON w.package_id=p.id WHERE w.id=$1",[id]);
  await receiver.fetch(`/staff/packages/${parcel.id}/identify`,{
    revision:parcel.revision,mode:"same_scope_batch",item_ids:[id],order_line_id:line.id,auto_create_print_job:false,require_label_readback:false,
  });
  const {body:{plan}} = await receiver.fetch("/staff/sampling-plans/lock",{
    order_id:payment.order_id,order_line_id:line.id,selection_method:"designated_samples",designated_item_ids:[id],allow_partial_batch:true,
  },"POST",201);
  const {body:compiled} = await receiver.fetch(`/staff/sampling-plans/${plan.id}/compile`,{});
  const path = `/staff/inspection-tasks/${compiled.tasks[0].id}`;
  const {body:task} = await inspector.fetch(path);
  const {body:started} = await inspector.fetch(`${path}/start`,{revision:task.revision});
  let rev = started.revision;
  assert.equal(task.item_id,id);
  assert.equal(task.commercial_photo_slots.length,5);
  const {rows:[operator]} = await pool.query("SELECT user_id FROM user_emails WHERE normalized_email='inspector@qcw.test'");
  async function insertPhoto(kind:string, sha:string, extra:{shot?:string; item?:string}={}) {
    const mediaId = randomUUID();
    const fixture = kind==="shot" ? await reportPhoto(sha.slice(0,16),{png:true}) : null;
    if(fixture)await pool.query("INSERT INTO private_files(key,data,mime) values($1,$2,'image/png')",[`m09-test/${mediaId}.png`,fixture.bytes]);
    await pool.query(`INSERT INTO media_assets(id,org_id,item_id,task_id,kind,object_key,mime,size_bytes,sha256,status,uploaded_by,component,shot_code)
      VALUES($1,$2,$3,$4,$5,$6,'image/png',1024,$7,'ready',$8,'main',$9)`,
      [mediaId,customerA.orgId,extra.item ?? id,task.id,kind,`m09-test/${mediaId}.png`,fixture?.digest??sha,operator.user_id,extra.shot ?? null]);
    return mediaId;
  }
  async function bind(mediaId:string, slot:string, status:number) {
    const response = await inspector.fetch(`${path}/shots`,{revision:rev,media_id:mediaId,component:"main",shot_code:slot},"POST",status);
    if (status === 200) rev = response.body.revision;
    return response.body;
  }
  const baseSha = sha256("m09-fixture-base");
  const basePhoto = await insertPhoto("shot",baseSha,{shot:task.content.shots.find((row:any) => row.required)?.code});
  const defect = await insertPhoto("defect",sha256("m09-fixture-defect"));
  const otherItem = await insertWarehouseItem(customerA.orgId,customerA.userId,`S-${randomUUID().slice(0,6).toUpperCase()}`);
  const wrongItemPhoto = await insertPhoto("commercial_photo",sha256("wrong-item"),{item:otherItem});
  const duplicatedBase = await insertPhoto("commercial_photo",(await reportPhoto(baseSha.slice(0,16),{png:true})).digest);
  for (const candidate of [basePhoto,defect,wrongItemPhoto,duplicatedBase]) {
    assert.equal((await bind(candidate,"m09_1",candidate === wrongItemPhoto || candidate === duplicatedBase ? 422 : 409)).error.code,"EVIDENCE_MISMATCH");
  }
  for (const shot of task.content.shots.filter((row:any) => row.required)) {
    if (shot.code === task.content.shots.find((row:any) => row.required)?.code) continue;
    await insertPhoto("shot",sha256(shot.code),{shot:shot.code});
  }
  const results = [];
  for (const check of task.content.checks) {
    results.push({item_key:check.key,component:"main",attempt:1,status:"RECORDED",method:check.method,is_final:true,
      typed_value:check.type === "boolean" ? true : "Observed during inspection.",
      ...(check.evidence ? {evidence_ids:[await insertPhoto("shot",sha256(check.key))]} : {}),
    });
  }
  const {body:saved} = await inspector.fetch(`${path}/results`,{revision:rev,results},"PUT",200);
  rev = saved.revision;
  const {body:missing} = await inspector.fetch(`${path}/completeness`);
  assert.deepEqual(missing.missing.map((entry:any) => entry.code),["m09_1","m09_2","m09_3","m09_4","m09_5"]);
  await inspector.fetch(`${path}/submit`,{revision:rev},"POST",409);
  const freeze = (status:number) => inspector.fetch("/staff/reports/business/freeze",
    {order_line_id:line.id,report_kind:"product_inspection"},"POST",status);
  await freeze(422);
  const submitReport=(kind="product_inspection",status=201)=>inspector.fetch("/staff/reports/business/one-click-submit",
    {order_line_id:line.id,report_kind:kind},"POST",status);
  await submitReport("product_inspection",422);
  const expectedOriginals = [];
  for (const slot of task.commercial_photo_slots) {
    const {bytes,digest:sha}=await reportPhoto(slot.code,{png:true});
    const mediaId = await insertPhoto("commercial_photo",sha);
    await pool.query("INSERT INTO private_files(key,data,mime) values($1,$2,'image/png')",[`m09-test/${mediaId}.png`,bytes]);
    await bind(mediaId,slot.code,200);
    expectedOriginals.push([mediaId,sha]);
  }
  await inspector.fetch(`${path}/submit`,{revision:rev});
  const seeded=await adminClient.fetch("/staff/admin/report-templates/seed",{},"POST",201);
  for (const t of seeded.body.templates) {
    await adminClient.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`,{});
    await reviewerClient.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`,{});
  }
  await submitReport("sample_comparison",422);
  const {body:frozen} = await submitReport();
  assert.equal(frozen.reused_facts,false);
  assert.equal(frozen.business_report.compiled_batch_id,null);
  assert(frozen.render_jobs.length>=2);
  assert.deepEqual(frozen.fact_version.facts.tasks.map((t:any)=>t.id),[task.id]);
  const photos = frozen.fact_version.facts.commercial_photos;
  assert.deepEqual(photos.map((photo:any) => [photo.evidence_id,photo.original_sha256]),expectedOriginals);
  assert(photos.every((photo:any) => photo.item_code === task.item_code));
  assert.equal(photos[3].detail,"Show the folded collar edge");
  await customer.fetch(`/media/${photos[0].evidence_id}`,undefined,"GET",404);
  const {getDefaultReportTemplateSpecs} = await import("../packages/core/report-templates");
  const {buildCanonicalRenderDocument,prepareReportIllustrations,renderReportHtml,renderReportPdf} = await import("../packages/core/report-renderer");
  const template = getDefaultReportTemplateSpecs().find(spec => spec.template_kind === "product_inspection")!;
  const facts = frozen.fact_version.facts;
  for (const locale of ["zh-CN","en-US"] as const) {
    const translationSnapshot = facts.inspection_results.filter((r:any)=>r.typed_value==="Observed during inspection.")
      .map((r:any)=>({source_key:`result:${r.task_id}:${r.component}:${r.item_key}:typed_value`,
        source_text:r.typed_value,source_kind:"human",translated_text:locale==="zh-CN"?"检查时观察到。":r.typed_value}));
    const {document,source_document_hash} = buildCanonicalRenderDocument({
      translationSnapshot,
      template:{...template,version_id:randomUUID(),version_no:1,semantic_version:"m09-test",config_hash:sha256("m09-test")},
      locale,facts,factVersionId:frozen.fact_version.id,factVersion:1,factHash:frozen.fact_version.fact_hash,
    });
    const media=await prepareReportIllustrations(document,facts);
    const html = renderReportHtml(document,source_document_hash,media).html;
    const pdf=await renderReportPdf(document,source_document_hash,media);
    assert(pdf.bytes.length>10000 && media.size>=5);
    if(process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
      const {mkdirSync,writeFileSync}=await import("node:fs");
      mkdirSync(".next/qc-report-review",{recursive:true});
      writeFileSync(`.next/qc-report-review/photography-${locale}.pdf`,pdf.bytes);
      writeFileSync(`.next/qc-report-review/photography-${locale}.html`,html);
    }
    assert((html.match(/data:image\/jpeg;base64,/g)??[]).length>=5);
    assert(html.includes(locale === "zh-CN" ? "加购专项照片" : "Purchased Photography"));
    assert(html.includes(task.item_code) && html.includes("Show the folded collar edge"));
    const sourceLabel = locale === "zh-CN" ? "客户要求原文" : "Customer request as submitted";
    const text = await extractPdfText(pdf.bytes);
    assert(html.includes(sourceLabel) && text.includes(sourceLabel) && text.includes(photos[3].detail));
    const translated = locale==="zh-CN" ? "检查时观察到。" : "Observed during inspection.";
    assert(html.includes(translated) && text.includes(translated));

    // Renderer-only M10 contract. No device proof or hardware availability is asserted here.
    const video = {evidence_id: randomUUID(), item_code:task.item_code, demonstration:"Open clasp <twice>",
      duration_ms:8350, max_duration_sec:30};
    const videoFacts = {...facts,commercial_videos:[video],commercial_photos:[],evidence_index:[
      {task_id:task.id, evidence_id:video.evidence_id, media_kind:"video", evidence_purpose:"inspection_shot",
       capture_key:"M10-1", original_sha256:sha256("synthetic video reference")} ]};
    const preview = buildCanonicalRenderDocument({
      template:{...template,version_id:randomUUID(),version_no:1,semantic_version:"m10-preview",config_hash:sha256("m10-preview")},
      translationSnapshot,locale,facts:videoFacts,factVersionId:randomUUID(),factVersion:1,factHash:sha256(JSON.stringify(videoFacts)),isTestSample:true,
    });
    const videoHtml = renderReportHtml(preview.document,preview.source_document_hash).html;
    const videoPdf = await renderReportPdf(preview.document,preview.source_document_hash);
    const videoText = await extractPdfText(videoPdf.bytes);
    assert(videoHtml.includes(sourceLabel) && videoText.includes(sourceLabel));
    assert(videoHtml.includes("Open clasp &lt;twice&gt;") && videoText.includes(video.demonstration));
    for(const label of locale==="zh-CN"?["实录 8.35 秒","委托上限 30 秒"]:["Recorded 8.35s","Commissioned limit 30s"]) {
      assert(videoHtml.includes(label) && videoText.includes(label));
    }
    if(process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
      const {writeFileSync}=await import("node:fs");
      writeFileSync(`.next/qc-report-review/video-preview-${locale}.pdf`,videoPdf.bytes);
      writeFileSync(`.next/qc-report-review/video-preview-${locale}.html`,videoHtml);
    }
    assert(photos.every((photo:any) => html.includes(`/api/v1/me/report-facts/${frozen.fact_version.id}/evidence/${photo.evidence_id}`) && html.includes(photo.original_sha256)));
  }

  const {inspectCandidate}=await import("./_helpers/review-rendered-candidate");
  const {executeReportRenderJobIsolated}=await import("../packages/core/report-renderer");
  const reportId=frozen.business_report.id;
  const query="/staff/reports/qa-queue?search="+encodeURIComponent(frozen.business_report.report_code);
  const queue = async()=> (await reviewerClient.fetch(query)).body.queue;
  assert.deepEqual((await reviewerClient.fetch(query+"-not-found")).body.queue,[]);
  assert.deepEqual((await queue()).map((r:any)=>r.id),[reportId]);
  for (const job of frozen.render_jobs) await executeReportRenderJobIsolated(job.job.id);
  const [pending] = await queue();
  assert.equal(pending.stage,"pending_qa");
  assert.deepEqual(new Set(pending.variants.map((v:any)=>v.artifact_kind)),new Set(["pdf","online_document"]));
  for(const variant of pending.variants) {
    const candidate=await inspectCandidate(reviewerClient,variant.id);
    assert.equal(candidate.candidate_sha256,variant.candidate_sha256);
    await reviewerClient.fetch(`/staff/reports/variants/${variant.id}/qa-review`,{decision:"approve",...candidate});
  }
  assert.equal((await queue())[0].stage,"qa_approved");
  const {body:release}=await reviewerClient.fetch(`/staff/reports/business/${reportId}/publish-release`,{});
  assert.equal(release.release.fact_version_id,frozen.fact_version.id);
  assert.equal((await queue())[0].stage,"published");
  assert.equal((await pool.query("SELECT state FROM orders WHERE id=$1",[payment.order_id])).rows[0].state,"report_ready");
  assert.equal((await pool.query("SELECT state FROM inspection_tasks WHERE id=$1",[task.id])).rows[0].state,"QA_APPROVED");
  await customer.fetch("/me/business-reports/"+reportId);
  const original = await customer.fetchRaw(`/me/report-facts/${frozen.fact_version.id}/evidence/${photos[0].evidence_id}`);
  assert(original.buffer.length>1000);
});

test("Fixed M02 freezes unscoped points and extra points, including full sample comparisons", async () => {
  const customer = new Client();
  await customer.loginWithMfa(customerA.email);
  const { body:{cart} } = await customer.fetch("/me/commerce/carts",{},"POST",201);
  const coverage = {module_code:"M02",coverage_qty:2,overlap_mode:"allow_overlap",unit_cents:0,subtotal_cents:0,
    pricing_snapshot:{option_code:"points_3",extra_points:1}};
  const group = {catalog_product_type_id:tShirtId,expected_inbound_qty:2,purchased_base_inspection_qty:2,
    preset:"custom",module_coverages:[coverage]};
  const groupPath = `/me/commerce/carts/${cart.id}/service-groups`;
  const standard = await customer.fetch(groupPath,{...group,service_type:"inspection"},"POST",201);
  const compare = await customer.fetch(groupPath,{...group,service_type:"compare"},"POST",201);
  const invalid = await customer.fetch(groupPath,{...group,service_type:"compare",
    module_coverages:[{...coverage,coverage_qty:1}]},"POST",422);
  assert.equal(invalid.body.error.code,"MEASUREMENT_SCOPE_UNAVAILABLE");
  const badExtra = await customer.fetch(groupPath,{...group,service_type:"inspection",
    module_coverages:[{...coverage,pricing_snapshot:{option_code:"points_3",extra_points:50}}]},"POST",422);
  assert.equal(badExtra.body.error.code,"MEASUREMENT_SCOPE_UNAVAILABLE");

  const { body:pay } = await customer.fetch(`/cart/${cart.id}/pay`,{channel:"stripe",confirm_price_change:true,
    acknowledgements:{terms_accepted:true,scope_limitations_accepted:true,storage_policy_accepted:true,no_aql_certification_accepted:true}});
  for (const { body:{service_group} } of [standard,compare]) {
    const frozen = pay.commercial_snapshot.groups.find((row:any) => row.group_id===service_group.id);
    assert.equal(frozen.measurement_execution.points.length,4);
    assert.equal(new Set(frozen.measurement_execution.points.map((point:any) => point.point_id)).size,4);
    assert.equal(frozen.line_items.find((item:any) => item.option_code==="extra_point").quantity,2);
  }
  const { rows:lines } = await pool.query("select attributes from order_lines where order_id=$1",[pay.order_id]);
  assert.equal(lines.length,2);
  assert(lines.every(row => row.attributes.measurement_execution.points.length===4));
  await customer.fetch(`/checkout/demo/${pay.attempt_id}`,{});
});

test("QC-AUD-011: selected non-prefix and all published M02 points survive pricing, purchase, receiving, execution and report freeze", async () => {
  const customer = new Client(), receiver = new Client(), inspector = new Client();
  await customer.loginWithMfa(customerB.email);
  await receiver.loginWithMfa("receiving@qcw.test");
  await inspector.loginWithMfa("inspector@qcw.test");
  const { body: catalog } = await customer.fetch("/me/commerce/catalog");
  const shirt = catalog.product_types.find((p: any) => p.id === tShirtId);
  const pointIds: string[] = shirt.measurement_point_options.map((p: any) => p.point_id);
  assert.equal(pointIds.length, 8);
  const { rows: [operator] } = await pool.query("SELECT user_id FROM user_emails WHERE normalized_email='inspector@qcw.test'");
  for (const mode of ["specified", "all"]) {
    const selected = mode === "all" ? pointIds : pointIds.slice(-4);
    const selection = { mode, point_ids: selected, template_version_id: shirt.measurement_template_version_id };
    const pricing = mode === "all" ? { option_code: "points_8" } : { option_code: "points_3", extra_points: 1 };
    const quote = (pick: unknown, status: number) => customer.fetch("/pricing/quote", {
      service_type: "inspection", product_type_code: "t_shirt", base_qty: 1, quote_kind: "formal",
      modules: [{ module_code: "M02", coverage_qty: 1, ...pricing, measurement_selection: pick }],
    }, "POST", status);
    const { body: quoted } = await quote(selection, 201);
    assert.deepEqual(quoted.compiled_task_plan.measurement_execution.points.map((point: any) => point.point_id), selected);
    const cost = mode === "specified" ? 1100 : 1800;
    assert.equal(quoted.line_items.filter((li: any) => li.module_code === "M02").reduce((sum: number, li: any) => sum + li.amount_cents, 0), cost);
    const { body: { cart } } = await customer.fetch("/me/commerce/carts", {}, "POST", 201);
    const add = (pick: unknown, status: number, attach = false) => customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`, {
      catalog_product_type_id: tShirtId, service_type: "inspection", preset: "custom", purchased_base_inspection_qty: 1, expected_inbound_qty: 1,
      ...(attach ? { pricing_quote_id: quoted.quote_id } : {}),
      module_coverages: [{ module_code: "M02", coverage_qty: 1, overlap_mode: "allow_overlap",
        pricing_snapshot: { ...pricing, measurement_selection: pick } }],
    }, "POST", status);
    if (mode === "specified") {
      const replaced = { ...selection, point_ids: pointIds.slice(0, 4) };
      assert.equal((await add(replaced, 409, true)).body.error.code, "QUOTE_SCOPE_MISMATCH");
      for (const bad of [
        { ...selection, template_version_id: randomUUID() }, { ...selection, mode: "all" },
        { ...selection, point_ids: ["invalid_point", ...selected.slice(1)] }, { ...selection, point_ids: selected.slice(1) },
        { ...selection, point_ids: [selected[1], ...selected.slice(1)] },
      ]) {
        assert.equal((await quote(bad, 422)).body.error.code, "MEASUREMENT_SCOPE_UNAVAILABLE");
        assert.equal((await add(bad, 422)).body.error.code, "MEASUREMENT_SCOPE_UNAVAILABLE");
      }
    }
    await add(selection, 201, true);
    const { body: payment } = await customer.fetch(`/cart/${cart.id}/pay`, { channel: "stripe", confirm_price_change: true,
      acknowledgements: { terms_accepted: true, scope_limitations_accepted: true, storage_policy_accepted: true, no_aql_certification_accepted: true } });
    const scope = payment.commercial_snapshot.groups[0].measurement_execution;
    assert.deepEqual(scope, quoted.compiled_task_plan.measurement_execution);
    assert.equal(scope.selection_mode, mode);
    await customer.fetch(`/checkout/demo/${payment.attempt_id}`, {});
    const { rows: [line] } = await pool.query("SELECT id,attributes FROM order_lines WHERE order_id=$1", [payment.order_id]);
    assert.deepEqual(line.attributes.measurement_execution, scope);
    assert.equal(line.attributes.module_coverages.find((m: any) => m.module_code === "M02").subtotal_cents, cost);

    const item = await insertWarehouseItem(customerB.orgId, customerB.userId, `S-${randomUUID().slice(0, 6).toUpperCase()}`);
    const { rows: [parcel] } = await pool.query("SELECT p.* FROM packages p JOIN warehouse_items w ON w.package_id=p.id WHERE w.id=$1", [item]);
    await receiver.fetch(`/staff/packages/${parcel.id}/identify`, {
      revision: parcel.revision, mode: "same_scope_batch", item_ids: [item], order_line_id: line.id, auto_create_print_job: false, require_label_readback: false,
    });
    const { body: { plan } } = await receiver.fetch("/staff/sampling-plans/lock", {
      order_id: payment.order_id, order_line_id: line.id, selection_method: "designated_samples", designated_item_ids: [item], allow_partial_batch: true,
    }, "POST", 201);
    const { body: compiled } = await receiver.fetch(`/staff/sampling-plans/${plan.id}/compile`, {});
    const path = `/staff/inspection-tasks/${compiled.tasks[0].id}`;
    const { body: task } = await inspector.fetch(path);
    assert.deepEqual(task.content.checks.filter((c: any) => c.unit === "cm").map((c: any) => c.key), selected);
    assert.deepEqual(task.measurement_diagram_state.points_state.map((pt: any) => pt.check_key), selected);
    const { body: start } = await inspector.fetch(path + "/start", { revision: task.revision });
    const { body: incomplete } = await inspector.fetch(path + "/completeness");
    assert(selected.every(code => incomplete.missing.some((row: any) => row.code === code)));
    await inspector.fetch(path + "/submit", { revision: start.revision }, "POST", 409);
    if (mode === "specified") {
      const foreign = shirt.measurement_point_options[0];
      const rejection = await inspector.fetch(path + "/autosave", { revision: start.revision, client_seq: 1, results: [{
        item_key: foreign.point_id, component: "main", attempt: 1, typed_value: 33, status: "RECORDED", unit: foreign.unit,
        method: foreign.method_en, is_final: true,
      }] }, "POST", 422);
      assert.equal(rejection.body.error.code, "RESULT_INVALID");
    }
    const fixturePhoto = async (component: string, shot?: string) => {
      const id = randomUUID(), objectKey = `measurement-test/${id}.jpg`;
      const fixture = await reportPhoto(id);
      await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')", [objectKey, fixture.bytes]);
      await pool.query(
        `INSERT INTO media_assets(id,org_id,order_id,item_id,task_id,kind,object_key,mime,size_bytes,sha256,status,uploaded_by,component,shot_code)
         VALUES ($1,$2,$3,$4,$5,'shot',$6,'image/jpeg',$7,$8,'ready',$9,$10,$11)`,
        [id, customerB.orgId, payment.order_id, item, task.id, objectKey, fixture.bytes.length, fixture.digest, operator.user_id, component, shot ?? null]);
      return id;
    };
    for (const shot of task.content.shots) if (shot.required) await fixturePhoto(shot.component ?? "main", shot.code);
    const results = [];
    for (const check of task.content.checks) {
      const component = check.component ?? "main";
      const attempts = check.type === "number" ? task.content.measurement_policy?.attempts ?? 1 : 1;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        results.push({ item_key: check.key, component, attempt, status: "RECORDED", method: check.method,
          typed_value: check.type === "number" ? 41 : check.type === "boolean" ? true : "Fixture observation",
          ...(check.unit ? { unit: check.unit } : {}), is_final: attempt === attempts,
          ...(check.evidence && attempt === 1 ? { evidence_ids: [await fixturePhoto(component)] } : {}) });
      }
    }
    const { body: saved } = await inspector.fetch(path + "/autosave", { revision: start.revision, client_seq: 1, results });
    await inspector.fetch(path + "/submit", { revision: saved.task.revision });
    const { body: frozen } = await inspector.fetch("/staff/reports/business/freeze",
      { order_line_id: line.id, report_kind: "product_inspection" }, "POST", 201);
    const facts = frozen.fact_version.facts;
    assert.deepEqual(facts.tasks[0].measurement_scope.point_ids, selected);
    assert.equal(facts.tasks[0].measurement_scope.template_version_id, selection.template_version_id);
    const readings = facts.inspection_results.filter((r: any) => r.unit === "cm");
    assert.deepEqual(readings.map((r: any) => r.item_key).sort(), [...selected].sort());
    assert(readings.every((r: any) => r.typed_value === 41 && r.method === scope.points.find((pt: any) => pt.point_id === r.item_key).method_en));
  }
});

test("QC-AUD-029: archived paid scope, independent recovery, revocation, immutable report and unresolved after-sales", async () => {
  const { exercisePaidScopeHistory } = await import("./_helpers/paid-scope-history");
  const archiveOwner = await createIsolatedCustomer(`archive-${randomUUID().slice(0,8)}@qcw.test`, "Archived customer",
    "QCW-ARCH-" + randomUUID().slice(0, 6).toUpperCase());
  await exercisePaidScopeHistory({ newClient: () => new Client(), customerB: archiveOwner, tShirtId, admin: adminClient,
    reviewer: reviewerClient, insertWarehouseItem });
});

test("QC-AUD-029: paid historical M10 compilation, receipt, scope conflicts and authorized internal review", async () => {
  const { exerciseArchivedVideo } = await import("./_helpers/paid-scope-history");
  const owner=await createIsolatedCustomer(`archive-video-${randomUUID().slice(0,8)}@qcw.test`,"Video archive",
    "QCW-AV-"+randomUUID().slice(0,6).toUpperCase());
  await exerciseArchivedVideo({newClient:()=>new Client(),customerB:owner,tShirtId,admin:adminClient,
    reviewer:reviewerClient,insertWarehouseItem,merchantInstanceId,legalEntityId});
});
