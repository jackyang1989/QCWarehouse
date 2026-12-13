import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
const { pool, transaction } = await import("../packages/db");
const { buildStandardShippingText } = await import("../packages/core/address-book");
const { seedAuthoritativeChinaRegions } = await import("../packages/core/regions-seed");
const { localizeErrorCode, t } = await import("../packages/core/i18n/messages");
const { customerTabs, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async fetch(
    reqPath: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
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
    const res = await handle(req, reqPath.split("?")[0]);
    for (const h of res.headers.getSetCookie?.() ?? []) {
      const [kv] = h.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${reqPath} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: data };
  }

  async loginEmail(email: string) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = now() WHERE token_hash = $1`, [sha256(cookie)]);
    }
  }
}

async function createEmailLogin(userId: string, email: string) {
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
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [
    userId,
    `Customer ${prefix}`,
  ]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [
    orgId,
    `Org ${prefix}`,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`,
    [userId, orgId, `Q${userId.slice(0, 7).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);

  const termsRes = await pool.query<{ id: string }>(
    `SELECT id FROM terms_versions WHERE kind = 'terms' AND effective_at <= now() ORDER BY effective_at DESC, id LIMIT 1`,
  );
  const client = new Client();
  await client.loginEmail(email);
  return { client, userId, orgId, termsId: termsRes.rows[0]?.id ?? "" };
}

async function createStaff(roles: string[], prefix: string) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [
    userId,
    `Staff ${prefix}`,
  ]);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email);
  return { client, userId };
}

async function lookupRegionPath(provCode: string, prefCode: string | null, cntyCode: string) {
  const v = await pool.query<{ id: string }>(`SELECT id FROM region_dataset_versions WHERE status = 'active' LIMIT 1`);
  const versionId = v.rows[0].id;
  const prov = (
    await pool.query<{ id: string }>(
      `SELECT id FROM regions WHERE version_id = $1 AND official_code = $2 LIMIT 1`,
      [versionId, provCode],
    )
  ).rows[0].id;
  const pref = prefCode
    ? (
        await pool.query<{ id: string }>(
          `SELECT id FROM regions WHERE version_id = $1 AND official_code = $2 LIMIT 1`,
          [versionId, prefCode],
        )
      ).rows[0].id
    : undefined;
  const cnty = (
    await pool.query<{ id: string }>(
      `SELECT id FROM regions WHERE version_id = $1 AND official_code = $2 LIMIT 1`,
      [versionId, cntyCode],
    )
  ).rows[0].id;
  return { versionId, province_region_id: prov, ...(pref ? { prefecture_region_id: pref } : {}), county_region_id: cnty };
}

let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;
let whStaff: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let adminUserId: string;
let baoanRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let pudongRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let baiyunRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let locPostId: string;
let whId: string;
let rateVersionId: string;
let categoryId: string;
let offerId: string;
let tplVersionId: string;

before(async () => {
  const actual = await pool.query<{ name: string }>(`SELECT current_database() AS name`);
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query(`DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])`, [
    ["admin", "receiving", "inspector"].map((n) => `${n}@qcw.test`),
  ]);

  const admRow = (
    await pool.query<{ user_id: string }>(`SELECT user_id FROM staff_roles WHERE role = 'super_admin' LIMIT 1`)
  ).rows[0];
  adminUserId = admRow.user_id;

  await transaction((db) => seedAuthoritativeChinaRegions(db, { includeTownships: false }));
  baoanRegion = await lookupRegionPath("440000", "440300", "440306");
  pudongRegion = await lookupRegionPath("310000", null, "310115");
  baiyunRegion = await lookupRegionPath("440000", "440100", "440111");

  custA = await createCustomer("addr-a");
  custB = await createCustomer("addr-b");
  whStaff = await createStaff(["warehouse_admin", "receiver"], "wh-addr");
  inspectorStaff = await createStaff(["inspector"], "insp-addr");

  whId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $2, '深圳47测试仓', 'Shenzhen WH47', 'active', true, true, true, true, $3)`,
    [whId, `WH47-${whId.slice(0, 4)}`, adminUserId],
  );
  locPostId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, warehouse_id, active)
     VALUES ($1, 'W47-POST-01', 'post_inspection', 40, $2, true)`,
    [locPostId, whId],
  );
  rateVersionId = randomUUID();
  await pool.query(
    `INSERT INTO shipping_rate_versions (id, version, rules, effective_at, published_by)
     VALUES ($1, 4701, '{"first_weight_g":1000,"first_cents":1500,"extra_step_g":1000,"extra_cents":500,"handling_cents":300}'::jsonb, now(), $2)`,
    [rateVersionId, adminUserId],
  );

  const tplRow = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE st.code = 'inspection' AND tv.state = 'PUBLISHED'
       LIMIT 1`,
    )
  ).rows[0]!;
  categoryId = tplRow.category_id;
  offerId = tplRow.offer_id;
  tplVersionId = tplRow.template_version_id;
});

after(async () => {
  await pool.end();
});

async function createDispatchReadyItem(cust = custA) {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const expId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const linkId = randomUUID();
  const taskId = randomUUID();
  const itemCode = `S47-${itemId.slice(0, 6).toUpperCase()}`;

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, sla_due_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'action_pending', 1, 2900, 'USD', now(), now() + interval '3 days', '{"label":"W47","lines":[]}'::jsonb)`,
    [orderId, cust.orgId, cust.userId, `QW47${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{"supplier_alias":"Supplier47","seller_id":"SEL47"}'::jsonb)`,
    [lineId, cust.orgId, orderId, offerId, categoryId, tplVersionId],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Garment 47","supplier_alias":"Supplier47","seller_id":"SEL47"}'::jsonb, true)`,
    [expId, lineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P47-${pkgId.slice(0, 6).toUpperCase()}`, cust.orgId, whId, locPostId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, location_id, intake_batch_id,
       identity_state, condition_state, custody_state, received_at, item_kind
     ) VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [itemId, itemCode, cust.orgId, pkgId, locPostId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, cust.orgId, lineId, expId, itemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, state, revision)
     VALUES ($1, $2, $3, $4, 'QA_APPROVED', 1)`,
    [taskId, lineId, linkId, tplVersionId],
  );
  return { orderId, itemId, itemCode, pkgId };
}

test("T47-1 (ADR-01/REG04/COM01): smart Chinese paste edge cases, adjacent forwarder codes & zero standalone member_code", async () => {
  // 1. Single-line no-newline forwarder text with inline member identifier at tail
  const noNewline = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "广东省深圳市宝安区福海大道88号A栋302转CW8899 张伟13812345678",
  });
  assert.equal("member_code" in noNewline.body, false);
  assert.equal("insert_position" in noNewline.body, false);
  assert.equal(noNewline.body.contact_phone_normalized, "13812345678");
  assert.equal(noNewline.body.region_path.county.official_code, "440306");
  assert.equal(noNewline.body.market_scope, "cn_mainland");
  assert(noNewline.body.detail_address.includes("CW8899"));

  // 2. Adjacent mobile + forwarder code preserves both phone & verbatim alphanumeric code
  const adjacent = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "张伟(M7788) 13900139000M7788 上海市浦东新区科苑路88号",
  });
  assert.equal(adjacent.body.contact_phone_normalized, "13900139000");
  assert(adjacent.body.recipient_name.includes("M7788"));
  assert(adjacent.body.detail_address.includes("M7788"));
  assert.equal(adjacent.body.region_path.county.official_code, "310115");

  // 3. Landline with extension & masked phone detection
  const landline = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "李四 0755-82345678-102 广东省深圳市宝安区航城大道99号",
  });
  assert.equal(landline.body.contact_phone_normalized, "0755-82345678-102");
  assert.equal(landline.body.ready_for_dispatch, true);

  const masked = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "赵六 138****5678 广东省深圳市宝安区福永街道1号",
  });
  assert.equal(masked.body.contact_phone_masked, true);
  assert.equal(masked.body.ready_for_dispatch, false);
  assert(masked.body.low_confidence_fields.includes("contact_phone_raw"));

  // 4. Ambiguous district ("朝阳区") flags needs_confirmation + multiple candidates
  const ambiguous = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "陈七 13600136000 朝阳区建国路88号",
  });
  assert.equal(ambiguous.body.needs_confirmation, true);
  assert(ambiguous.body.candidates.length >= 2);
  assert(ambiguous.body.low_confidence_fields.includes("region_path"));

  // 5. HK/MO/TW recognized safely without auto mainland eligibility
  const hk = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "Wong Tai Sin 852-91234567 香港九龍旺角彌敦道100號",
  });
  assert.equal(hk.body.market_scope, "hk_mo_tw");
  assert.equal(hk.body.domestic_auto_quote_eligible, false);

  // 6. Standalone member_code / insert_position explicitly rejected (422 MEMBER_CODE_FIELD_RETIRED)
  await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Legacy rejected",
      recipient_name: "张伟",
      contact_phone_raw: "13812345678",
      ...baoanRegion,
      detail_address: "福海大道88号",
      member_code: "CW8899",
    },
    "POST",
    422,
  );
});

test("T47-2 (ADR-01/REG05): multi-address book, human confirmation, masked display & default/archive guards", async () => {
  // 1. Raw pasted address with confirmed=false OR omitted confirmed rejected (422)
  await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Unconfirmed Fwd",
      raw_input_text: "张伟(CW8899) 13812345678 广东省深圳市宝安区福海大道88号(CW8899)",
      confirmed: false,
      recipient_name: "张伟(CW8899)",
      contact_phone_raw: "13812345678",
      ...baoanRegion,
      detail_address: "福海大道88号(CW8899)",
    },
    "POST",
    422,
  );
  await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Unconfirmed Omitted Fwd",
      raw_input_text: "张伟(CW8899) 13812345678 广东省深圳市宝安区福海大道88号(CW8899)",
      recipient_name: "张伟(CW8899)",
      contact_phone_raw: "13812345678",
      ...baoanRegion,
      detail_address: "福海大道88号(CW8899)",
    },
    "POST",
    422,
  );

  // 2. Masked phone rejected for domestic dispatchable snapshot (422)
  await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Masked Fwd",
      recipient_name: "张伟",
      contact_phone_raw: "138****5678",
      ...baoanRegion,
      detail_address: "福海大道88号",
    },
    "POST",
    422,
  );

  // 3. Create Forwarder A (default), Forwarder B, Supplier Return, and International Billing
  const fwdA = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Baoan Fwd A",
      is_default_forwarder: true,
      confirmed: true,
      raw_input_text: "张伟(CW8899) 13812345678 广东省深圳市宝安区福海大道88号(入库码CW8899)",
      recipient_name: "张伟(CW8899)",
      contact_phone_raw: "13812345678",
      region_version_id: baoanRegion.versionId,
      province_region_id: baoanRegion.province_region_id,
      prefecture_region_id: baoanRegion.prefecture_region_id,
      county_region_id: baoanRegion.county_region_id,
      detail_address: "福海大道88号A栋302(入库码CW8899)",
      postal_code: "518103",
      delivery_note: "请贴外箱码入库",
    },
    "POST",
    201,
  );
  assert.equal(fwdA.body.is_default_forwarder, true);
  assert.equal(fwdA.body.domestic_deliverable, true);
  assert(fwdA.body.formatted_shipping_text.includes("张伟(CW8899)"));

  const fwdB = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Pudong Fwd B",
      recipient_name: "陈九(PD2201)",
      contact_phone_raw: "13922223333",
      region_version_id: pudongRegion.versionId,
      province_region_id: pudongRegion.province_region_id,
      prefecture_region_id: pudongRegion.prefecture_region_id,
      county_region_id: pudongRegion.county_region_id,
      detail_address: "科苑路88号2号库(PD2201)",
    },
    "POST",
    201,
  );

  // Supplier return cannot be marked as default forwarder (422)
  await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "supplier_return",
      nickname: "Seller Baiyun",
      is_default_forwarder: true,
      recipient_name: "李厂商",
      contact_phone_raw: "13711112222",
      region_version_id: baiyunRegion.versionId,
      province_region_id: baiyunRegion.province_region_id,
      prefecture_region_id: baiyunRegion.prefecture_region_id,
      county_region_id: baiyunRegion.county_region_id,
      detail_address: "均禾大道12号退货部",
    },
    "POST",
    422,
  );

  const supRet = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "supplier_return",
      nickname: "Seller Baiyun",
      recipient_name: "李厂商",
      contact_phone_raw: "13711112222",
      region_version_id: baiyunRegion.versionId,
      province_region_id: baiyunRegion.province_region_id,
      prefecture_region_id: baiyunRegion.prefecture_region_id,
      county_region_id: baiyunRegion.county_region_id,
      detail_address: "均禾大道12号退货部",
    },
    "POST",
    201,
  );

  // DB CHECK constraint also blocks forcing supplier_return as default forwarder
  await assert.rejects(
    pool.query(`UPDATE customer_address_book SET is_default_forwarder = true WHERE id = $1`, [supRet.body.id]),
    (err: { code?: string }) => err.code === "23514",
  );

  // International billing address requires NO mainland region codes & stays non-domestic-deliverable
  const intl = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "international_billing",
      nickname: "US HQ Billing",
      recipient_name: "Jane Doe",
      contact_phone_raw: "+1-415-555-0199",
      detail_address: "500 Howard St, San Francisco, CA",
      postal_code: "94105",
      market_scope: "international",
    },
    "POST",
    201,
  );
  assert.equal(intl.body.domestic_deliverable, false);

  // 4. List masks phones and omits raw unmasked phone
  const list = await custA.client.fetch("/me/addresses");
  assert.equal(list.body.default_forwarder_id, fwdA.body.id);
  const fwdASummary = list.body.items.find((x: { id: string }) => x.id === fwdA.body.id);
  assert.equal(fwdASummary.phone_masked, "138****5678");
  assert.equal("contact_phone_raw" in fwdASummary, false);

  // 5. Archiving default forwarder without replacement or clear_default fails (409), or with supplier_return fails (422)
  await custA.client.fetch(`/me/addresses/${fwdA.body.id}/archive`, { revision: fwdA.body.revision }, "POST", 409);
  await custA.client.fetch(
    `/me/addresses/${fwdA.body.id}/archive`,
    { revision: fwdA.body.revision, replacement_default_id: supRet.body.id },
    "POST",
    422,
  );
  await custA.client.fetch(
    `/me/addresses/${fwdA.body.id}/archive`,
    { revision: fwdA.body.revision, replacement_default_id: fwdB.body.id },
    "POST",
    200,
  );

  const listAfter = await custA.client.fetch("/me/addresses");
  assert.equal(listAfter.body.default_forwarder_id, fwdB.body.id);

  // Duplicate detection triggers on similar active Forwarder B
  const dupParse = await custA.client.fetch("/me/addresses/parse", {
    raw_text: "陈九(PD2201) 13922223333 上海市浦东新区科苑路88号2号库(PD2201)",
  });
  assert(dupParse.body.possible_duplicates.some((d: { id: string }) => d.id === fwdB.body.id));

  // PATCH with raw_input_text without confirmation rejected (422), then 3-tier -> Shanghai Pudong & HK switching works cleanly
  const tempEditEntry = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "other_domestic",
      nickname: "Region Switch Test",
      recipient_name: "林八",
      contact_phone_raw: "13511110000",
      ...baoanRegion,
      detail_address: "测试路1号",
    },
    "POST",
    201,
  );
  await custA.client.fetch(
    `/me/addresses/${tempEditEntry.body.id}`,
    {
      revision: tempEditEntry.body.revision,
      raw_input_text: "林八 13511110000 上海市浦东新区张江1号",
      confirmed: false,
    },
    "PATCH",
    422,
  );
  const editedToShanghai = await custA.client.fetch(
    `/me/addresses/${tempEditEntry.body.id}`,
    {
      revision: tempEditEntry.body.revision,
      province_region_id: pudongRegion.province_region_id,
      county_region_id: pudongRegion.county_region_id,
      detail_address: "浦东大道188号",
      confirmed: true,
    },
    "PATCH",
    200,
  );
  assert.equal(editedToShanghai.body.prefecture_region_id, null);
  assert.deepEqual(editedToShanghai.body.region_path_names_zh, ["上海市", "浦东新区"]);

  const editedToHk = await custA.client.fetch(
    `/me/addresses/${editedToShanghai.body.id}`,
    {
      revision: editedToShanghai.body.revision,
      market_scope: "hk_mo_tw",
      detail_address: "香港九龍旺角彌敦道100號",
      confirmed: true,
    },
    "PATCH",
    200,
  );
  assert.equal(editedToHk.body.market_scope, "hk_mo_tw");
  assert.equal(editedToHk.body.domestic_deliverable, false);
  assert.equal(editedToHk.body.province_region_id, null);
});

test("T47-3 (ADR-02/REG12): immutable dispatch/quote snapshots on address edit, quote expiry on amend, paid & handover guards", async () => {
  const addr1 = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Primary Hub",
      is_default_forwarder: true,
      recipient_name: "王五(WH55)",
      contact_phone_raw: "13655556666",
      ...baoanRegion,
      region_version_id: baoanRegion.versionId,
      detail_address: "福永街道100号(WH55)",
    },
    "POST",
    201,
  );
  const addr2 = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Alt Pudong Hub",
      recipient_name: "赵七(SH77)",
      contact_phone_raw: "13577778888",
      ...pudongRegion,
      region_version_id: pudongRegion.versionId,
      detail_address: "张江高科66号(SH77)",
    },
    "POST",
    201,
  );

  const itemA = await createDispatchReadyItem(custA);
  // International non-domestic address cannot be selected for domestic dispatch (422)
  const intl = (await custA.client.fetch("/me/addresses?address_type=international_billing")).body.items[0];
  await custA.client.fetch(
    "/me/dispositions",
    {
      item_id: itemA.itemId,
      action: "to_forwarder",
      address_book_id: intl.id,
      terms_version_id: custA.termsId,
    },
    "POST",
    422,
  );

  // Authorize to_forwarder cleanly via address_book_id WITHOUT separate member_code
  const disp = await custA.client.fetch(
    "/me/dispositions",
    {
      item_id: itemA.itemId,
      order_id: itemA.orderId,
      action: "to_forwarder",
      address_book_id: addr1.body.id,
      terms_version_id: custA.termsId,
    },
    "POST",
    201,
  );
  const batch = await custA.client.fetch("/dispatch-batches", { disposition_ids: [disp.body.id] }, "POST", 201);
  // Triggering staff copy against an open shipment must not bypass the warehouse release contract.
  const shipmentCopy=`/staff/addresses/snapshots/${addr1.body.latest_snapshot_id}/copy`;
  await whStaff.client.fetch(shipmentCopy,{},"POST",409);
  await whStaff.client.fetch(shipmentCopy,{batch_id:batch.body.batch_id},"POST",409);
  await whStaff.client.fetch(`/staff/addresses/snapshots/${addr2.body.latest_snapshot_id}/copy`,{batch_id:batch.body.batch_id},"POST",403);
  const confirmed = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}/confirm`, {
    revision: batch.body.revision,
  });
  const quote = await whStaff.client.fetch(`/staff/dispatch-batches/${batch.body.batch_id}/quote`, {
    revision: confirmed.body.revision,
    rate_version_id: rateVersionId,
    parcels: [{ item_ids: [itemA.itemId], weight_g: 800 }],
  });

  // 1. Edit customer address book entry -> mints NEW snapshot, does NOT mutate confirmed batch or quote snapshot!
  const editedAddr1 = await custA.client.fetch(
    `/me/addresses/${addr1.body.id}`,
    {
      revision: addr1.body.revision,
      recipient_name: "王五改(WH55-NEW)",
      detail_address: "福永街道999号新仓",
    },
    "PATCH",
    200,
  );
  assert.notEqual(editedAddr1.body.latest_snapshot_id, addr1.body.latest_snapshot_id);

  const batchBeforeAmend = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}`);
  assert.equal(batchBeforeAmend.body.address_snapshot_id, addr1.body.latest_snapshot_id);
  assert.equal(batchBeforeAmend.body.destination_snapshot.recipient, "王五(WH55)");
  assert.equal(batchBeforeAmend.body.quotes[0].snapshot.destination.recipient, "王五(WH55)");

  // 2. Amending unpaid batch to addr2 swaps address_snapshot_id, expires unaccepted quote & voids unpaid charge
  const amended = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}/amend`, {
    revision: quote.body.revision,
    address_book_id: addr2.body.id,
    reason: "Customer switched dispatch destination before payment",
  });
  assert.equal(amended.body.state, "confirmed");
  const afterAmend = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}`);
  assert.equal(afterAmend.body.address_snapshot_id, addr2.body.latest_snapshot_id);
  assert.equal(afterAmend.body.destination_snapshot.recipient, "赵七(SH77)");
  const oldQuoteRow = await pool.query<{ expires_at: Date }>(
    `SELECT expires_at FROM dispatch_quote_versions WHERE batch_id = $1 ORDER BY revision ASC LIMIT 1`,
    [batch.body.batch_id],
  );
  assert(new Date(oldQuoteRow.rows[0].expires_at) <= new Date());

  // 3. Re-quote -> simulate settled payment -> amend triggers payment_refund ticket without deleting paid record;
  //    then handover -> post-handover amend blocked 409
  const reQuoted = await whStaff.client.fetch(`/staff/dispatch-batches/${batch.body.batch_id}/quote`, {
    revision: afterAmend.body.revision,
    rate_version_id: rateVersionId,
    parcels: [{ item_ids: [itemA.itemId], weight_g: 800 }],
  });
  const q2Row = await pool.query<{ id: string; revision: number }>(
    `SELECT id, revision FROM dispatch_quote_versions WHERE batch_id = $1 ORDER BY revision DESC LIMIT 1`,
    [batch.body.batch_id],
  );
  const acceptedQuote = await custA.client.fetch(`/quotes/${q2Row.rows[0].id}/accept`, {
    revision: q2Row.rows[0].revision,
  });
  const checkout = await custA.client.fetch(`/charges/${acceptedQuote.body.charge_item_id}/checkout`, {
    quote_revision: q2Row.rows[0].revision,
  });
  await custA.client.fetch(`/checkout/demo/${checkout.body.attempt_id}`, {});
  const settled = (await pool.query(
    `SELECT p.id, p.state, p.funds_received_at, b.state batch_state FROM charge_items c
     JOIN payments p ON p.id=c.applied_payment_id AND p.charge_item_id=c.id
     JOIN dispatch_quote_versions q ON q.id=c.dispatch_quote_id JOIN dispatch_batches b ON b.id=q.batch_id
     WHERE c.id=$1 AND b.id=$2`, [acceptedQuote.body.charge_item_id,batch.body.batch_id],
  )).rows[0];
  assert.equal(settled?.state,"succeeded");
  assert(settled.funds_received_at instanceof Date);
  assert.equal(settled.batch_state,"paid");

  const paidBatch = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}`);
  const staleAmend = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}/amend`, {
    revision: reQuoted.body.revision,
    address_book_id: editedAddr1.body.id,
    reason: "Changed forwarder after payment before packing",
  }, "POST", 409);
  assert.equal(staleAmend.body.error.code,"VERSION_CONFLICT");
  const paidAmended = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}/amend`, {
    revision: paidBatch.body.revision,
    address_book_id: editedAddr1.body.id,
    reason: "Changed forwarder after payment before packing",
  });
  assert(paidAmended.body.refund_ticket_no);
  const ticketRow = (
    await pool.query<{ details: { destination_changed?: boolean } }>(
      `SELECT details FROM tickets WHERE public_no = $1`,
      [paidAmended.body.refund_ticket_no],
    )
  ).rows[0];
  assert.equal(ticketRow.details.destination_changed, true);
  assert.equal((await pool.query("select applied_payment_id from charge_items where id=$1",[acceptedQuote.body.charge_item_id])).rows[0].applied_payment_id,settled.id);

  // Handover guard: once a shipment on the batch is handed over, destination amendments are rejected (409)
  const shipId = randomUUID();
  await pool.query(
    `INSERT INTO shipments (id, batch_id, weight_g, state, packed_media_ids, handed_by, carrier_code, tracking_norm, shipped_at)
     VALUES ($1, $2, 800, 'shipped', $3::uuid[], $4, 'sf', $5, now())`,
    [shipId, batch.body.batch_id, [], whStaff.userId, `SF47${shipId.slice(0, 8).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO shipment_items (shipment_id, batch_id, item_id) VALUES ($1, $2, $3)`,
    [shipId, batch.body.batch_id, itemA.itemId],
  );
  const bCur = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}`);
  await custA.client.fetch(
    `/dispatch-batches/${batch.body.batch_id}/amend`,
    {
      revision: bCur.body.revision,
      address_book_id: addr2.body.id,
      reason: "Attempt post-handover edit",
    },
    "POST",
    409,
  );
});

test("T47-4 (SEC-01): cross-customer isolation, staff copy RBAC + audit redaction, member code dedupe & DB immutability triggers", async () => {
  const listA = await custA.client.fetch("/me/addresses");
  const targetAddr = listA.body.items[0];
  const itemB = await createDispatchReadyItem(custB);

  // 1. Cross-customer access & dispatch snapshot hijack denied (403 / 404)
  await custB.client.fetch(`/me/addresses/${targetAddr.id}`, undefined, "GET", 403);
  await custB.client.fetch(
    `/me/addresses/${targetAddr.id}`,
    { revision: targetAddr.revision, nickname: "Hijacked" },
    "PATCH",
    403,
  );
  await custB.client.fetch(`/me/addresses/${targetAddr.id}/default`, {}, "POST", 403);
  await custB.client.fetch(`/me/addresses/${targetAddr.id}/archive`, { clear_default: true }, "POST", 403);
  await custB.client.fetch(
    "/me/dispositions",
    {
      item_id: itemB.itemId,
      action: "to_forwarder",
      address_book_id: targetAddr.id,
      terms_version_id: custB.termsId,
    },
    "POST",
    404,
  );
  await custB.client.fetch(
    "/me/dispositions",
    {
      item_id: itemB.itemId,
      action: "to_forwarder",
      address_snapshot_id: targetAddr.latest_snapshot_id,
      terms_version_id: custB.termsId,
    },
    "POST",
    403,
  );

  // 2. Staff RBAC & Privacy-safe audit check on staff shipping copy endpoint
  await inspectorStaff.client.fetch(`/staff/addresses/snapshots/${targetAddr.latest_snapshot_id}/copy`, {}, "POST", 403);
  await inspectorStaff.client.fetch(`/staff/orgs/${custA.orgId}/addresses`, undefined, "GET", 403);

  const staffRead = await whStaff.client.fetch(`/staff/orgs/${custA.orgId}/addresses`);
  assert(staffRead.body.items.some((x: { id: string }) => x.id === targetAddr.id));
  assert.equal("contact_phone_raw" in staffRead.body.items[0], false);

  const copied = await whStaff.client.fetch(`/staff/addresses/snapshots/${targetAddr.latest_snapshot_id}/copy`, {
    purpose_note: "Cainiao manual waybill prep",
  });
  assert(copied.body.formatted_shipping_text.includes("收件人："));

  // Cross-org batch_id supplied to staff copy endpoint is rejected (403 FORBIDDEN)
  const batchBDisp = await custB.client.fetch(
    "/me/dispositions",
    {
      item_id: itemB.itemId,
      action: "to_forwarder",
      destination: undefined,
      terms_version_id: custB.termsId,
      address_book_id: (
        await custB.client.fetch(
          "/me/addresses",
          {
            address_type: "freight_forwarder",
            nickname: "Cust B Fwd",
            recipient_name: "李四B",
            contact_phone_raw: "13988887777",
            ...baoanRegion,
            detail_address: "福永大道1号",
          },
          "POST",
          201,
        )
      ).body.id,
    },
    "POST",
    201,
  );
  const batchB = await custB.client.fetch("/dispatch-batches", { disposition_ids: [batchBDisp.body.id] }, "POST", 201);
  await whStaff.client.fetch(
    `/staff/addresses/snapshots/${targetAddr.latest_snapshot_id}/copy`,
    { batch_id: batchB.body.batch_id },
    "POST",
    403,
  );

  // Audit log MUST NOT store plaintext recipient, phone, or street detail
  const auditRow = (
    await pool.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit_events WHERE action = 'copy_shipping_address_text' AND entity_id = $1 ORDER BY at DESC LIMIT 1`,
      [targetAddr.latest_snapshot_id],
    )
  ).rows[0];
  const serializedAudit = JSON.stringify(auditRow.after);
  assert.equal(serializedAudit.includes(copied.body.contact_phone), false);
  assert.equal(serializedAudit.includes(copied.body.recipient_name), false);

  // 3. Legacy member_code deduplication helper never duplicates embedded code
  const deduped = buildStandardShippingText(
    {
      recipient_name: "张伟(CW8899)",
      contact_phone_raw: "13812345678",
      region_path_names_zh: ["广东省", "深圳市", "宝安区"],
      detail_address: "福海大道88号(CW8899)",
    },
    "CW8899",
  );
  assert.equal(deduped.split("CW8899").length - 1, 2);

  // 4. Immutability DB triggers (SQLSTATE 55000 on customer_address_usage_log & address_snapshots trigger)
  await assert.rejects(
    pool.query(`DELETE FROM customer_address_usage_log WHERE org_id = $1`, [custA.orgId]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE customer_address_usage_log SET note = 'tampered' WHERE org_id = $1`, [custA.orgId]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE address_snapshots SET detail_address = 'tampered' WHERE id = $1`, [targetAddr.latest_snapshot_id]),
  );
});

test("T47-5 (PAGE-C26): portal routing, bilingual resources, no standalone member_code UI & adminTabs parity", async () => {
  const addrRoute = resolvePortalRoute("/addresses");
  assert.deepEqual(addrRoute, { area: "customer", view: "customer-addresses" });
  assert(customerTabs.some(([p]) => p === "/addresses"));

  assert.equal(t("zh-CN", "tab.customer.addresses"), "地址簿");
  assert.equal(t("en-US", "tab.customer.addresses"), "Address Book");
  assert.notEqual(localizeErrorCode("MEMBER_CODE_FIELD_RETIRED", "zh-CN"), "error.MEMBER_CODE_FIELD_RETIRED");
  assert.notEqual(localizeErrorCode("DEFAULT_ADDRESS_ACTION_REQUIRED", "en-US"), "error.DEFAULT_ADDRESS_ACTION_REQUIRED");

  // UI page must never expose standalone member_code input and supports direct municipalities/province counties
  const uiSrc = readFileSync("app/customer-addresses.tsx", "utf8");
  assert.equal(uiSrc.includes('name="member_code"'), false);
  assert.equal(uiSrc.includes('name="insert_position"'), false);
  assert(uiSrc.includes('x.level === "prefecture"'));
  assert(uiSrc.includes('x.level === "county"'));
  assert(uiSrc.includes("PAGE-C26"));

  // adminTabs parity invariant
  assert.deepEqual(
    staffTabs("admin", ["finance"]).map(([p]) => p),
    ["/admin", "/admin/finance"],
  );
  assert.deepEqual(
    staffTabs("admin", ["support"]).map(([p]) => p),
    ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"],
  );
  assert.deepEqual(
    staffTabs("admin", ["template_admin"]).map(([p]) => p),
    ["/admin", "/admin/settings", "/admin/translations"],
  );
});
