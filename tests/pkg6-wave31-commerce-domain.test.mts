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
    assert.equal(
      res.status,
      expected,
      `${method} ${path} expected ${expected} got ${res.status}: ${text}`,
    );
    return { status: res.status, headers: res.headers, body: parsed };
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
  await pool.query(
    `INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`,
    [orgId, orgName],
  );
  await pool.query(
    `INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`,
    [userId, orgId],
  );
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`,
    [userId, orgId, receivingCode],
  );
  return { userId, orgId, email, receivingCode };
}

let catalogProductTypeId: string;
let legalEntityId: string;
let merchantInstanceId: string;
let customerA: { userId: string; orgId: string; email: string; receivingCode: string };
let customerB: { userId: string; orgId: string; email: string; receivingCode: string };
const adminEmail = "admin@qcw.test";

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

  const admin = new Client();
  await admin.loginWithMfa(adminEmail, true);
  await admin.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await admin.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await admin.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await admin.fetch("/staff/admin/capabilities", {
    code: "measurement_tool",
    method: "calibrated_tape_ruler",
  }, "POST", 200);

  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test", true);
  await reviewer.fetch(`/staff/admin/capabilities/${capTool.body.id}/approve`, {}, "POST", 200);

  for (const module of ["M04"]) {
    const { body: checks } = await admin.fetch(`/staff/admin/knowledge/entities/check_item?module_code=${module}`);
    await reviewer.fetch("/staff/admin/knowledge/entities/check_item/batch-publish", {
      ids: checks.items.map((item: { id: string }) => item.id), note: "Isolated visual check procedures",
    }, "POST", 200);
  }

  const { body: modList } = await admin.fetch("/staff/admin/knowledge/entities/inspection_module");
  const unpubMods = modList.items
    .filter((m: { status: string }) => m.status !== "published")
    .map((m: { id: string }) => m.id);
  if (unpubMods.length > 0) {
    await reviewer.fetch("/staff/admin/knowledge/entities/inspection_module/batch-publish", {
      ids: unpubMods,
      public_sellable: true,
      note: "Publish inspection modules under Wave 32 T02 gates",
    }, "POST", 200);
  }

  const { body: mtList } = await admin.fetch("/staff/admin/measurement-templates");
  const unpubMts = (mtList.templates ?? mtList.items ?? [])
    .filter((t: { status: string }) => t.status !== "published")
    .map((t: { id: string }) => t.id);
  if (unpubMts.length > 0) {
    await reviewer.fetch("/staff/admin/measurement-templates/batch-publish", {
      ids: unpubMts,
      note: "Publish measurement templates under Wave 32 T02 gates",
    }, "POST", 200);
  }

  const { body: ptList } = await admin.fetch("/staff/admin/knowledge/entities/product_type");
  const unpubPts = ptList.items
    .filter((p: { category_slug: string; status: string }) => p.category_slug === "apparel" && p.status !== "published")
    .map((p: { id: string }) => p.id);
  if (unpubPts.length > 0) {
    await reviewer.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
      ids: unpubPts,
      public_sellable: true,
      note: "Publish apparel catalog for Wave 31 commerce domain tests",
    }, "POST", 200);
  }
  const { body: booksRes } = await admin.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected seeded apparel_modular_usd pricing book.");
  await admin.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "wave31 seed" }, "POST", 200);
  await reviewer.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "Approve v1 sandbox pricing" }, "POST", 200);

  const catRow = (
    await pool.query<{ id: string }>(
      `SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`,
    )
  ).rows[0];
  assert(catRow, "Expected t_shirt catalog_product_types row.");
  catalogProductTypeId = catRow.id;

  const existingEntity = (
    await pool.query<{ id: string }>(`SELECT id FROM legal_entities LIMIT 1`)
  ).rows[0];
  if (existingEntity) {
    legalEntityId = existingEntity.id;
  } else {
    legalEntityId = randomUUID();
    await pool.query(
      `INSERT INTO legal_entities (
         id, entity_code, entity_type, public_trade_name, legal_name,
         jurisdiction, contact_email, service_address, status
       ) VALUES ($1, $2, 'company', 'QCW Test', 'QCW Test LLC', 'US', 'legal@qcwarehouse.test', '100 Main St', 'active')`,
      [legalEntityId, `LE-T204-${randomUUID().slice(0, 6)}`],
    );
  }

  const existingMerchant = (
    await pool.query<{ id: string }>(
      `SELECT id FROM merchant_instances WHERE legal_entity_id = $1 LIMIT 1`,
      [legalEntityId],
    )
  ).rows[0];
  if (existingMerchant) {
    merchantInstanceId = existingMerchant.id;
  } else {
    merchantInstanceId = randomUUID();
    await pool.query(
      `INSERT INTO merchant_instances (
         id, instance_code, provider, environment, legal_entity_id,
         external_account_id, supported_currencies, settlement_account_masked, status
       ) VALUES ($1, $2, 'stripe', 'sandbox', $3, $4, ARRAY['USD'], '****1234', 'accepting_new')`,
      [
        merchantInstanceId,
        `MI-T204-${randomUUID().slice(0, 6)}`,
        legalEntityId,
        `acct_test_${randomUUID().slice(0, 8)}`,
      ],
    );
  }

  customerA = await createIsolatedCustomer(
    `t204-a-${randomUUID().slice(0, 6)}@qcw.test`,
    "Wave31 Customer A",
    `QCW-A${randomUUID().slice(0, 6).toUpperCase()}`,
  );
  customerB = await createIsolatedCustomer(
    `t204-b-${randomUUID().slice(0, 6)}@qcw.test`,
    "Wave31 Customer B",
    `QCW-B${randomUUID().slice(0, 6).toUpperCase()}`,
  );
});

after(async () => {
  await pool.end();
});

test("TASK-204 (1/3): Lightweight cart without mandatory product profile, per-module coverage, sampling plan & immutable receivable snapshot", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);

  // Verify customer can create a cart with ZERO B2B profile, ZERO history product, ZERO SKU/PO
  const cartRes = await clientA.fetch(
    "/me/commerce/carts",
    { ui_locale_at_creation: "zh-CN" },
    "POST",
    201,
  );
  assert.equal(cartRes.body.requires_product_profile, false);
  const cartId = cartRes.body.cart.id;
  // Report locale defaults to en-US independent of UI locale zh-CN (§46)
  assert.deepEqual(cartRes.body.cart.report_locale_set, ["en-US"]);
  assert.equal(cartRes.body.cart.primary_report_locale, "en-US");

  // Reject invalid coverage where purchased_base_inspection_qty > expected_inbound_qty
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      expected_inbound_qty: 10,
      purchased_base_inspection_qty: 12,
    },
    "POST",
    422,
  );

  // Reject module coverage exceeding expected_inbound_qty
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      expected_inbound_qty: 20,
      purchased_base_inspection_qty: 20,
      module_coverages: [
        { module_code: "M02", coverage_qty: 25, overlap_mode: "allow_overlap", unit_cents: 250, subtotal_cents: 6250 },
      ],
    },
    "POST",
    422,
  );

  // Reject mismatched client module coverage arithmetic (subtotal_cents !== coverage_qty * unit_cents)
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      expected_inbound_qty: 20,
      purchased_base_inspection_qty: 20,
      module_coverages: [
        { module_code: "M02", coverage_qty: 10, overlap_mode: "allow_overlap", unit_cents: 1200, subtotal_cents: 1 },
      ],
    },
    "POST",
    422,
  );

  // Add valid full-batch partial-inspection group (50 inbound, 20 base inspected, 10 M02, 5 M04 dedicated)
  // Server derives authoritative pricing: 20*500 + 10*1200 + 5*700 = 25500 cents ($255.00)
  const groupRes = await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      expected_inbound_qty: 50,
      purchased_base_inspection_qty: 20,
      is_full_batch_inbound: true,
      uninspected_custody_policy: { trigger: "follow_order_report_publish", free_days: 15 },
      sampling_strategy: "per_sku",
      sampling_plan: { denominator: "per_sku", rounding: "ceil", overlap_policy: "allow_overlap" },
      module_coverages: [
        { module_code: "M02", coverage_qty: 10, overlap_mode: "allow_overlap", unit_cents: 1200, subtotal_cents: 12000 },
        { module_code: "M04", coverage_qty: 5, overlap_mode: "dedicated_sample", unit_cents: 700, subtotal_cents: 3500 },
      ],
    },
    "POST",
    201,
  );
  assert.equal(groupRes.body.service_group.expected_inbound_qty, 50);
  assert.equal(groupRes.body.service_group.purchased_base_inspection_qty, 20);
  assert.equal(groupRes.body.service_group.is_full_batch_inbound, true);
  assert.equal(groupRes.body.service_group.module_coverages.length, 2);
  assert.equal(groupRes.body.service_group.quoted_total_cents, 25500);

  // Reject client-tampered amount_cents on freeze-receivable-link (P0 anti-tampering)
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/freeze-receivable-link`,
    {
      service_group_id: groupRes.body.service_group.id,
      legal_entity_id: legalEntityId,
      merchant_instance_id: merchantInstanceId,
      amount_cents: 0,
      storage_policy_snapshot: { free_days: 15 },
    },
    "POST",
    409,
  );

  // Reject quote-substitution attack: a smaller $5 (1-item) quote cannot undercut a $255 group or attach to a 20-item group
  const smallQuoteA = await clientA.fetch(
    "/pricing/quote",
    { service_type: "inspection", product_type_code: "t_shirt", base_qty: 1, quote_kind: "formal" },
    "POST",
    201,
  );
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      pricing_quote_id: smallQuoteA.body.quote_id,
      expected_inbound_qty: 20,
      purchased_base_inspection_qty: 20,
    },
    "POST",
    409,
  );
  await clientA.fetch(
    `/me/commerce/carts/${cartId}/freeze-receivable-link`,
    {
      service_group_id: groupRes.body.service_group.id,
      pricing_quote_id: smallQuoteA.body.quote_id,
      legal_entity_id: legalEntityId,
      merchant_instance_id: merchantInstanceId,
      storage_policy_snapshot: { free_days: 15 },
    },
    "POST",
    409,
  );

  // Freeze quote-to-receivable link using authoritative server calculation
  const freezeRes = await clientA.fetch(
    `/me/commerce/carts/${cartId}/freeze-receivable-link`,
    {
      service_group_id: groupRes.body.service_group.id,
      legal_entity_id: legalEntityId,
      merchant_instance_id: merchantInstanceId,
      storage_policy_snapshot: { free_days: 15 },
    },
    "POST",
    201,
  );
  const linkId = freezeRes.body.link.id;
  assert.equal(freezeRes.body.link.amount_cents, 25500);
  assert.deepEqual(freezeRes.body.link.report_locale_set, ["en-US"]);

  // Updating B2B profile & default report locale later MUST NOT alter frozen historical link
  const b2bUpdate = await clientA.fetch(
    "/me/b2b-profile",
    {
      business_name: "Acme Apparel Co.",
      brand_or_store_name: "Acme Studio",
      business_country: "US",
      billing_details: {
        billing_name: "Acme Apparel LLC",
        tax_id: "US-99-1234567",
        invoice_email: "ap@acme-apparel.example",
      },
      default_report_locale: "zh-CN",
      default_report_locale_set: ["en-US", "zh-CN"],
    },
    "PUT",
    200,
  );
  assert.equal(b2bUpdate.body.historical_snapshots_untouched, true);
  assert.equal(b2bUpdate.body.profile.billing_details.is_auth_principal, false);

  const reloadedCart = await clientA.fetch(`/me/commerce/carts/${cartId}`, undefined, "GET", 200);
  assert.deepEqual(reloadedCart.body.receivable_links[0].report_locale_set, ["en-US"]);
  assert.equal(reloadedCart.body.receivable_links[0].frozen_snapshot.customer_b2b_snapshot, null);

  // DB immutability trigger MUST reject modifying frozen fields (including service_group_id/created_by/created_at) or deleting link
  await assert.rejects(
    () => pool.query(`UPDATE commerce_quote_receivable_links SET amount_cents = 999 WHERE id = $1`, [linkId]),
    /cannot be modified/i,
  );
  await assert.rejects(
    () => pool.query(`UPDATE commerce_quote_receivable_links SET service_group_id = NULL WHERE id = $1`, [linkId]),
    /cannot be modified/i,
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM commerce_quote_receivable_links WHERE id = $1`, [linkId]),
    /cannot be deleted/i,
  );
});

test("TASK-204 (2/3): Customer product history precipitation, explicit split & strict cross-customer isolation", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);

  const createdHist = await clientA.fetch(
    "/me/product-history",
    {
      catalog_product_type_id: catalogProductTypeId,
      display_alias: "2026 SS Heavy Tee",
      supplier_alias: "Guangzhou Knit Mill A",
      default_module_codes: ["M01", "M02"],
      provenance: "auto_precipitated",
    },
    "POST",
    201,
  );
  const histIdA = createdHist.body.item.id;

  const updatedHist = await clientA.fetch(
    `/me/product-history/${histIdA}`,
    { favorite: true, notes: "Verified neckline stitching" },
    "PATCH",
    200,
  );
  assert.equal(updatedHist.body.item.favorite, true);
  assert.equal(updatedHist.body.item.notes, "Verified neckline stitching");

  // Explicitly clearing nullable fields with null MUST persist null (P2 fix)
  const clearedHist = await clientA.fetch(
    `/me/product-history/${histIdA}`,
    { notes: null },
    "PATCH",
    200,
  );
  assert.equal(clearedHist.body.item.notes, null);

  // Explicit split proves non-auto-merge separation
  const splitRes = await clientA.fetch(
    `/me/product-history/${histIdA}/split`,
    {
      display_alias: "2026 SS Heavy Tee - Mill B",
      supplier_alias: "Dongguan Knit Mill B",
      rationale: "Different fabric mill even though same category and color",
    },
    "POST",
    201,
  );
  assert.equal(splitRes.body.item.provenance, "split_from_history");
  assert.equal(splitRes.body.parent_history_id, histIdA);

  // Cross-customer isolation: Customer B cannot read, mutate, or attach Customer A's history
  const clientB = new Client();
  await clientB.loginWithMfa(customerB.email);

  const listB = await clientB.fetch("/me/product-history", undefined, "GET", 200);
  assert.equal(listB.body.items.length, 0);

  await clientB.fetch(`/me/product-history/${histIdA}`, { display_alias: "Hijacked" }, "PATCH", 404);

  const cartB = await clientB.fetch("/me/commerce/carts", {}, "POST", 201);
  await clientB.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      history_product_id: histIdA,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
    },
    "POST",
    403,
  );

  // Cross-tenant IDOR: Customer B cannot attach Customer A's pricing_quote
  const clientAQuoteClient = new Client();
  await clientAQuoteClient.loginWithMfa(customerA.email);
  const quoteARes = await clientAQuoteClient.fetch(
    "/pricing/quote",
    {
      service_type: "inspection",
      product_type_code: "t_shirt",
      base_qty: 3,
      quote_kind: "formal",
    },
    "POST",
    201,
  );
  const quoteIdA = quoteARes.body.quote_id;
  await clientB.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: catalogProductTypeId,
      pricing_quote_id: quoteIdA,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
    },
    "POST",
    403,
  );
});

test("TASK-204 (3/3): Protected receiving code rotation (MFA enforced), in-transit attribution, non-credential guard & audit snapshot immutability", async () => {
  const clientA = new Client();
  await clientA.loginWithMfa(customerA.email);

  const profileA = await clientA.fetch("/me/b2b-profile", undefined, "GET", 200);
  assert.equal(profileA.body.receiving_identity.is_auth_credential, false);
  assert.equal(profileA.body.receiving_identity.active_receiving_code, customerA.receivingCode);

  // Customer cannot call staff receiving-code attribution lookup
  await clientA.fetch(
    `/staff/admin/receiving-codes/resolve?code=${encodeURIComponent(customerA.receivingCode)}`,
    undefined,
    "GET",
    403,
  );

  // Admin with STALE MFA must be rejected (403)
  const staleAdmin = new Client();
  await staleAdmin.loginWithMfa(adminEmail, false);
  await staleAdmin.fetch(
    `/staff/admin/customers/${customerA.orgId}/receiving-code/rotate`,
    { reason: "Should fail without fresh MFA", in_transit_grace_days: 90 },
    "POST",
    403,
  );

  // Admin with fresh MFA rotates Customer A's receiving code
  const admin = new Client();
  await admin.loginWithMfa(adminEmail, true);

  const rotated = await admin.fetch(
    `/staff/admin/customers/${customerA.orgId}/receiving-code/rotate`,
    { reason: "Suspected label leak on external supplier forwarder", in_transit_grace_days: 90 },
    "POST",
    200,
  );
  const newCode = rotated.body.active_code.receiving_code;
  assert.notEqual(newCode, customerA.receivingCode);
  assert.equal(rotated.body.previous_code.status, "retired_in_transit");

  // Old retired code still resolves to Customer A for in-transit parcels, never grants data access
  const resolveOld = await admin.fetch(
    `/staff/admin/receiving-codes/resolve?code=${encodeURIComponent(customerA.receivingCode)}`,
    undefined,
    "GET",
    200,
  );
  assert.equal(resolveOld.body.matched, true);
  assert.equal(resolveOld.body.org_id, customerA.orgId);
  assert.equal(resolveOld.body.status, "retired_in_transit");
  assert.equal(resolveOld.body.accepts_in_transit_parcel, true);
  assert.equal(resolveOld.body.grants_customer_data_access, false);

  // New active code also resolves to Customer A
  const resolveNew = await admin.fetch(
    `/staff/admin/receiving-codes/resolve?code=${encodeURIComponent(newCode)}`,
    undefined,
    "GET",
    200,
  );
  assert.equal(resolveNew.body.matched, true);
  assert.equal(resolveNew.body.org_id, customerA.orgId);
  assert.equal(resolveNew.body.status, "active");

  // DB protection: retired code CANNOT be reassigned to Customer B or deleted
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status)
         VALUES ($1, $2, $3, 'active')`,
        [customerB.orgId, customerB.userId, customerA.receivingCode],
      ),
    /unique|duplicate/i,
  );
  await assert.rejects(
    () =>
      pool.query(
        `UPDATE customer_receiving_code_history SET org_id = $1 WHERE receiving_code = $2`,
        [customerB.orgId, customerA.receivingCode],
      ),
    /immutable|cannot be reassigned/i,
  );
  await assert.rejects(
    () =>
      pool.query(
        `DELETE FROM customer_receiving_code_history WHERE receiving_code = $1`,
        [customerA.receivingCode],
      ),
    /cannot be deleted/i,
  );

  // Admin customer B2B profile view & audit snapshot immutability
  const adminView = await admin.fetch(
    `/staff/admin/customers/${customerA.orgId}/b2b-profile`,
    undefined,
    "GET",
    200,
  );
  assert(adminView.body.audit_snapshots.length >= 1, "Expected immutable audit snapshots.");
  const snapId = adminView.body.audit_snapshots[0].id;
  await assert.rejects(
    () => pool.query(`DELETE FROM customer_profile_audit_snapshots WHERE id = $1`, [snapId]),
    /append-only and immutable/i,
  );

  // Expired in_transit_grace_until MUST return accepts_in_transit_parcel: false (P2 fix)
  await pool.query(
    `UPDATE customer_receiving_code_history SET in_transit_grace_until = now() - interval '1 hour' WHERE receiving_code = $1`,
    [customerA.receivingCode],
  );
  const expiredCodeRes = await admin.fetch(
    `/staff/admin/receiving-codes/resolve?code=${encodeURIComponent(customerA.receivingCode)}`,
    undefined,
    "GET",
    200,
  );
  assert.equal(expiredCodeRes.body.accepts_in_transit_parcel, false);

  // Restriction requires fresh MFA (403 on stale MFA) & enforces ACCOUNT_SERVICE_RESTRICTED on customer writes (P1 fix)
  await staleAdmin.fetch(
    `/staff/admin/customers/${customerB.orgId}/restriction`,
    { service_restriction_status: "restricted", reason: "Stale MFA check" },
    "PATCH",
    403,
  );
  await admin.fetch(
    `/staff/admin/customers/${customerB.orgId}/restriction`,
    { service_restriction_status: "restricted", reason: "Chargeback hold verification" },
    "PATCH",
    200,
  );
  const restrictedB = new Client();
  await restrictedB.loginWithMfa(customerB.email);
  await restrictedB.fetch("/me/commerce/carts", {}, "POST", 403);
  await restrictedB.fetch("/me/b2b-profile", { business_name: "Blocked Edit" }, "PUT", 403);
  await admin.fetch(
    `/staff/admin/customers/${customerB.orgId}/restriction`,
    { service_restriction_status: "active", reason: "Restriction lifted" },
    "PATCH",
    200,
  );
  await restrictedB.fetch("/me/commerce/carts", {}, "POST", 201);
});
