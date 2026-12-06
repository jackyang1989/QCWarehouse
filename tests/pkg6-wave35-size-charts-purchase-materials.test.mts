import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import sharp from "sharp";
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
const origin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool, transaction } = await import("../packages/db");
const { addEmailOtpIdentity } = await import("../packages/core/auth");
const { receivingCode } = await import("../packages/core/common");

let catalogProductTypeId = "";
let publishedTemplateId = "";

class Client {
  private jar = new Map<string, string>();
  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const multipart = body instanceof FormData;
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(origin + "/api/v1" + path, {
      method,
      headers: {
        cookie: [...this.jar].map(([k, v]) => k + "=" + v).join("; "),
        ...(method !== "GET"
          ? {
              origin,
              "Idempotency-Key": key,
              ...(csrf ? { "x-csrf-token": csrf } : {}),
              ...(!multipart ? { "content-type": "application/json" } : {}),
            }
          : {}),
      },
      ...(body !== undefined ? { body: multipart ? body : JSON.stringify(body) } : {}),
    });
    const response = await handle(req, path.split("?")[0]);
    for (const c of response.headers.getSetCookie()) {
      const match = c.match(/^([^=]+)=([^;]*)/);
      if (match) this.jar.set(match[1], match[2]);
    }
    const data = await response.json();
    assert.equal(response.status, expected, `${method} ${path} -> expected ${expected}, got ${response.status}: ${JSON.stringify(data)}`);
    return data;
  }
  async fetchRaw(apiRelativeUrl: string, expected = 200) {
    const cleanPath = apiRelativeUrl.replace(/^\/api\/v1/, "");
    const req = new Request(origin + "/api/v1" + cleanPath, {
      method: "GET",
      headers: {
        cookie: [...this.jar].map(([k, v]) => k + "=" + v).join("; "),
      },
    });
    const response = await handle(req, cleanPath.split("?")[0]);
    const buf = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, expected, `GET ${cleanPath} -> expected ${expected}, got ${response.status}: ${buf.toString("utf8").slice(0, 300)}`);
    return buf;
  }
  async login(email: string, freshMfa = false) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const out = await this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
    if (freshMfa) {
      const cookie = this.jar.get("session");
      if (cookie) {
        await pool.query("update sessions set mfa_at = now() where token_hash = $1", [
          createHash("sha256").update(cookie).digest("hex"),
        ]);
      }
    }
    return out;
  }
  async uploadAttachment(bytes: Buffer, mime: string, filename: string) {
    const fd = new FormData();
    fd.set("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    return (await this.fetch("/me/media", fd, "POST", 201)).id as string;
  }
}

async function loginAs(email: string, freshMfa = false) {
  const c = new Client();
  await c.login(email, freshMfa);
  return c;
}

async function createIsolatedCustomer(email: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, $2, 'en')", [userId, email]);
    await db.query("insert into organizations(id, name) values($1, $2)", [orgId, "Org " + email]);
    await db.query("insert into memberships(user_id, org_id) values($1, $2)", [userId, orgId]);
    await db.query("insert into customer_receiving_profiles(user_id, org_id, receiving_code) values($1, $2, $3)", [
      userId,
      orgId,
      receivingCode(),
    ]);
    const em = (
      await db.query<{ id: string }>(
        `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
         values($1, $2::text, ($2::text)::citext, now(), true, true) returning id`,
        [userId, email],
      )
    ).rows[0];
    await addEmailOtpIdentity(db, userId, em.id);
  });
  return { client: await loginAs(email), userId, orgId };
}

async function addOrgTeammate(orgId: string, email: string) {
  const userId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, $2, 'en')", [userId, email]);
    await db.query("insert into memberships(user_id, org_id, role) values($1, $2, 'member')", [userId, orgId]);
    await db.query("insert into customer_receiving_profiles(user_id, org_id, receiving_code) values($1, $2, $3)", [
      userId,
      orgId,
      receivingCode(),
    ]);
    const em = (
      await db.query<{ id: string }>(
        `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
         values($1, $2::text, ($2::text)::citext, now(), true, true) returning id`,
        [userId, email],
      )
    ).rows[0];
    await addEmailOtpIdentity(db, userId, em.id);
  });
  return loginAs(email);
}

async function renderTextPng(lines: string[]): Promise<Buffer> {
  const tspans = lines
    .map(
      (line, i) =>
        `<text x="36" y="${54 + i * 54}" font-family="Arial, PingFang SC, sans-serif" font-size="24" fill="#111111">${line
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")}</text>`,
    )
    .join("");
  const height = Math.max(240, 70 + lines.length * 56);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}"><rect width="100%" height="100%" fill="#ffffff"/>${tspans}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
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
    ["receiving", "inspector", "reviewer", "finance", "admin", "customer", "support"].map((n) => n + "@qcw.test"),
  ]);

  const admin = await loginAs("admin@qcw.test", true);
  const reviewer = await loginAs("reviewer@qcw.test", true);

  // Publish apparel knowledge base, capabilities, measurement templates, and pricing book
  await admin.fetch("/staff/admin/knowledge/seed-init", {});
  await admin.fetch("/staff/admin/measurement-templates/seed-init", {});
  await admin.fetch("/staff/admin/pricing/seed-init", {});

  const capTool = await admin.fetch("/staff/admin/capabilities", {
    code: "measurement_tool",
    method: "calibrated_tape_ruler",
  });
  await reviewer.fetch(`/staff/admin/capabilities/${capTool.id}/approve`, {});

  const mods = await admin.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewer.fetch("/staff/admin/knowledge/entities/inspection_module/batch-publish", {
    ids: mods.items.map((m: { id: string }) => m.id),
    public_sellable: true,
    note: "Publish apparel modules for Wave 35",
  });
  const mts = await admin.fetch("/staff/admin/measurement-templates");
  const mtIds = (mts.templates ?? []).map((t: { id: string }) => t.id);
  publishedTemplateId = mtIds[0];
  assert(publishedTemplateId, "Expected seeded measurement template");
  await reviewer.fetch("/staff/admin/measurement-templates/batch-publish", {
    ids: mtIds,
    note: "Publish measurement templates for Wave 35",
  });
  const pts = await admin.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = pts.items.filter((p: { category_slug: string }) => p.category_slug === "apparel").map((p: { id: string }) => p.id);
  await reviewer.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
    ids: apparelPts,
    public_sellable: true,
    note: "Publish apparel product types for Wave 35",
  });
  const books = await admin.fetch("/staff/admin/pricing/books");
  const book = books.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected apparel_modular_usd book");
  await admin.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "Wave 35 submit" });
  await reviewer.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "Wave 35 publish" });

  catalogProductTypeId = (await pool.query<{ id: string }>("select id from catalog_product_types where code = 't_shirt' limit 1")).rows[0].id;
});

after(() => pool.end());

test("PKG-6 Wave 35 (TASK-206 · E439–E441): Structured Size Charts & Optional Purchase Materials", async (t) => {
  const admin = await loginAs("admin@qcw.test", true);
  const inspector = await loginAs("inspector@qcw.test");
  const { client: customer, orgId: custOrgId } = await createIsolatedCustomer(`w35-c1-${randomUUID().slice(0, 6)}@qcw.test`);
  const { client: otherCustomer } = await createIsolatedCustomer(`w35-c2-${randomUUID().slice(0, 6)}@qcw.test`);

  // Ensure customer can add a standard 3-step cart group with ZERO size chart or purchase upload first
  const cartResp = await customer.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cartId = String(cartResp.cart.id);
  const groupResp = await customer.fetch(`/me/commerce/carts/${cartId}/service-groups`, {
    group_label: "Apparel Tee Batch",
    catalog_product_type_id: catalogProductTypeId,
    service_type: "inspection",
    expected_inbound_qty: 5,
    purchased_base_inspection_qty: 5,
    preset: "standard",
  }, "POST", 201);
  const groupId = String(groupResp.service_group.id);
  const initialBundle = await customer.fetch(`/cart?cart_id=${cartId}`);
  assert.equal(initialBundle.service_groups[0].measurement_spec_mode, "record_actual_only");
  assert.equal(initialBundle.service_groups[0].active_measurement_spec, null);

  await t.test("T35-1: Manual size chart + record_actual_only + SKU/size/point/item overrides without profiles or price mutation", async () => {
    const preHistory = (await pool.query<{ n: number }>("select count(*)::int n from customer_product_history where org_id = $1", [custOrgId])).rows[0].n;
    const prePrice = await customer.fetch(`/me/commerce/carts/${cartId}/reprice`, {});

    // 1) Record-actual-only requires zero tolerances
    const recOnly = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Record Actual Only Spec",
      source_kind: "manual",
      evaluation_mode: "record_actual_only",
      unit: "cm",
      rows: [
        {
          sku_ref: "SKU-BLK",
          size_label: "M",
          item_index: 1,
          point_code: "chest_half",
          point_label: "Chest Width (flat half)",
          circumference_mode: "flat_half",
          unit: "cm",
        },
      ],
    }, "POST", 201);
    const recConfirmed = await customer.fetch(`/me/size-charts/${recOnly.spec.id}/confirm`, {});
    assert.equal(recConfirmed.spec.status, "confirmed");
    assert.equal(recConfirmed.spec.evaluation_mode, "record_actual_only");

    // 2) Full manual spec with tolerances & multi-SKU overrides binds cleanly and never touches cart pricing or history profiles
    const manualSpec = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Garment Flat Spec v1",
      source_kind: "manual",
      evaluation_mode: "spec_with_tolerance",
      unit: "cm",
      rows: [
        {
          sku_ref: "SKU-BLK",
          size_label: "M",
          point_code: "chest_half",
          point_label: "Chest Width (flat half)",
          circumference_mode: "flat_half",
          unit: "cm",
          target_value: 54,
          tolerance_plus: 1.0,
          tolerance_minus: 1.0,
        },
        {
          sku_ref: "SKU-WHT",
          size_label: "M",
          item_index: 2,
          point_code: "chest_half",
          point_label: "Chest Width (flat half)",
          circumference_mode: "flat_half",
          unit: "cm",
          target_value: 55,
          tolerance_plus: 1.0,
          tolerance_minus: 0.5,
        },
      ],
    }, "POST", 201);
    const manualConf = await customer.fetch(`/me/size-charts/${manualSpec.spec.id}/confirm`, {});
    assert.equal(manualConf.spec.status, "confirmed");
    assert.match(manualConf.spec.spec_sha256, /^[a-f0-9]{64}$/);

    const cartReload = await customer.fetch(`/cart?cart_id=${cartId}`);
    assert.equal(cartReload.service_groups[0].measurement_spec_mode, "confirmed_spec");
    assert.equal(cartReload.service_groups[0].active_measurement_spec.id, manualSpec.spec.id);

    const postPrice = await customer.fetch(`/me/commerce/carts/${cartId}/reprice`, {});
    assert.equal(postPrice.summary.total_cents, prePrice.summary.total_cents);
    assert.ok(postPrice.summary.total_cents > 0);
    const postHistory = (await pool.query<{ n: number }>("select count(*)::int n from customer_product_history where org_id = $1", [custOrgId])).rows[0].n;
    assert.equal(postHistory, preHistory, "Size chart must NEVER auto-create product history profiles");
  });

  await t.test("T35-2: CSV paste detects mixed units, half/full conflict, body-size cue & missing tolerance; blocks until confirmed", async () => {
    // Mixed unit + half chest = 112 cm (semantic conflict!) + body height cue
    const badPaste = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Ambiguous Paste Table",
      source_kind: "csv_paste",
      raw_table_text: [
        "Size,Half Chest Width (cm),Sleeve Length (inch),Height Weight Ref",
        "M,112,24,170",
      ].join("\n"),
    }, "POST", 201);
    const warningCodes = new Set((badPaste.spec.semantic_warnings ?? []).map((w: { code: string }) => w.code));
    assert.equal(warningCodes.has("MIXED_UNIT_CONFLICT"), true);
    assert.equal(warningCodes.has("CIRCUMFERENCE_SEMANTIC_CONFLICT"), true);
    assert.equal(warningCodes.has("BODY_SIZE_CONFIRMATION_REQUIRED"), true);

    // Blocked without body size confirmation
    await customer.fetch(`/me/size-charts/${badPaste.spec.id}/confirm`, {
      confirm_flagged_rows: true,
    }, "POST", 422);

    // Blocked on circumference conflict even if body size confirmed unless human verifies flagged rows
    await customer.fetch(`/me/size-charts/${badPaste.spec.id}/confirm`, {
      body_size_conversion_confirmed: true,
      confirm_flagged_rows: false,
    }, "POST", 422);

    // Fix unit/basis and missing tolerances via PATCH, then confirm
    await customer.fetch(`/me/size-charts/${badPaste.spec.id}`, {
      unit: "cm",
      measurement_basis: "garment_full_circumference",
      rows: [
        {
          size_label: "M",
          point_code: "chest_full",
          point_label: "Chest Circumference",
          circumference_mode: "full_circumference",
          unit: "cm",
          target_value: 112,
          tolerance_plus: 1.5,
          tolerance_minus: 1.5,
          human_verified: true,
        },
      ],
    }, "PATCH");
    const fixedConf = await customer.fetch(`/me/size-charts/${badPaste.spec.id}/confirm`, {});
    assert.equal(fixedConf.spec.status, "confirmed");

    // P1-3 regression: Single-unit half/full circumference conflict blocks empty confirm even without body-size/mixed-unit cues
    const singleUnitConflict = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Single-Unit Conflict Table",
      source_kind: "csv_paste",
      raw_table_text: [
        "Size,Half Chest Width (cm)",
        "M,112 +/- 1",
      ].join("\n"),
    }, "POST", 201);
    const singleWarn = new Set((singleUnitConflict.spec.semantic_warnings ?? []).map((w: { code: string }) => w.code));
    assert.equal(singleWarn.has("MIXED_UNIT_CONFLICT"), false);
    assert.equal(singleWarn.has("CIRCUMFERENCE_SEMANTIC_CONFLICT"), true);
    const blkConf = await customer.fetch(`/me/size-charts/${singleUnitConflict.spec.id}/confirm`, {}, "POST", 422);
    assert.equal(blkConf.error.code, "LOW_CONFIDENCE_OR_CONFLICT_UNCONFIRMED");

    // P2-3 regression: English preposition "in" and CSV double quotes must NOT false-trigger MIXED_UNIT_CONFLICT
    const englishCm = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Quoted English In Table",
      source_kind: "csv_paste",
      raw_table_text: [
        '"Point (cm)","M","L"',
        '"Chest measured in flat (cm)","54 +/- 1","56 +/- 1"',
      ].join("\n"),
    }, "POST", 201);
    const engWarn = new Set((englishCm.spec.semantic_warnings ?? []).map((w: { code: string }) => w.code));
    assert.equal(engWarn.has("MIXED_UNIT_CONFLICT"), false);
    const engConf = await customer.fetch(`/me/size-charts/${englishCm.spec.id}/confirm`, {});
    assert.equal(engConf.spec.status, "confirmed");

    // Round 2 P2-1 & Nit 3 regressions:
    // (a) Unquoted inch mark M,21" parses cleanly as inch 21
    const unquotedInch = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Unquoted Inch Spec",
      source_kind: "csv_paste",
      evaluation_mode: "record_actual_only",
      raw_table_text: 'Size,Chest\nM,21"',
    }, "POST", 201);
    assert.equal(unquotedInch.spec.rows[0].unit, "inch");
    assert.equal(unquotedInch.spec.rows[0].target_value, 21);

    // (b) MIXED_UNIT_CONFLICT blocks confirmation even in record_actual_only mode
    const mixedActualOnly = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Mixed Units Record Actual Only",
      source_kind: "manual",
      evaluation_mode: "record_actual_only",
      unit: "cm",
      rows: [
        { size_label: "M", point_code: "chest", point_label: "Chest", circumference_mode: "flat_half", unit: "cm", target_value: 54 },
        { size_label: "L", point_code: "sleeve", point_label: "Sleeve", circumference_mode: "linear", unit: "inch", target_value: 24 },
      ],
    }, "POST", 201);
    const mixedRecBlk = await customer.fetch(`/me/size-charts/${mixedActualOnly.spec.id}/confirm`, {}, "POST", 422);
    assert.equal(mixedRecBlk.error.code, "MIXED_UNIT_CONFLICT");
  });

  let confirmedSpecId = "";

  await t.test("T35-3: Real PaddleOCR size chart extraction + OCR-disabled manual fallback never blocks checkout (IN-01/RUX06/R02)", async () => {
    // 1) Real OCR extraction from PNG size chart
    const scPng = await renderTextPng([
      "SIZE CHART",
      "Point,M,L",
      "Chest Width (flat half),54,56",
      "Body Length,70,72",
    ]);
    const scMediaId = await customer.uploadAttachment(scPng, "image/png", "size_chart_real.png");
    const ocrDraft = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "OCR Extracted Tee Chart",
      source_kind: "ocr_assisted",
      source_media_id: scMediaId,
      evaluation_mode: "spec_with_tolerance",
    }, "POST", 201);
    assert.equal(ocrDraft.ocr_failed, false);
    assert.ok(ocrDraft.spec.source_ocr_job_id);
    assert.ok(ocrDraft.spec.original_media_url.includes(scMediaId));

    // Customer verifies/fills tolerances before locking (rows without tolerances cannot lock spec_with_tolerance)
    await customer.fetch(`/me/size-charts/${ocrDraft.spec.id}/confirm`, { confirm_flagged_rows: true }, "POST", 422);
    const patchedRows = (ocrDraft.spec.rows as Array<Record<string, unknown>>).map((r) => ({
      ...r,
      tolerance_plus: 1.0,
      tolerance_minus: 1.0,
      human_verified: true,
    }));
    await customer.fetch(`/me/size-charts/${ocrDraft.spec.id}`, { rows: patchedRows }, "PATCH");
    const ocrConf = await customer.fetch(`/me/size-charts/${ocrDraft.spec.id}/confirm`, { confirm_flagged_rows: true });
    assert.equal(ocrConf.spec.status, "confirmed");
    confirmedSpecId = String(ocrConf.spec.id);

    // 2) With OCR disabled: ocr_assisted gracefully falls back to manual editable draft and checkout stays open
    await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: false, lifecycle_state: "disabled" });
    try {
      const fbDraft = await customer.fetch("/me/size-charts", {
        service_group_id: groupId,
        title: "Fallback Manual Size Chart",
        source_kind: "ocr_assisted",
        source_media_id: scMediaId,
        evaluation_mode: "record_actual_only",
        rows: [
          {
            size_label: "L",
            point_code: "chest",
            point_label: "Chest",
            circumference_mode: "flat_half",
            unit: "cm",
          },
        ],
      }, "POST", 201);
      assert.equal(fbDraft.ocr_failed, true);
      assert.equal(fbDraft.ocr_error_code, "OCR_DISABLED");
      assert.equal(fbDraft.manual_fallback_available, true);

      const repriceStillOk = await customer.fetch(`/me/commerce/carts/${cartId}/reprice`, {});
      assert.ok(repriceStillOk.summary.total_cents > 0);
    } finally {
      await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: true, lifecycle_state: "enabled" });
    }
  });

  await t.test("T35-4: TASK-196 template suggested tolerances require explicit customer confirmation", async () => {
    const tplDraft = await customer.fetch("/me/size-charts", {
      service_group_id: groupId,
      title: "Template Suggested Spec",
      source_kind: "template_default",
      measurement_template_id: publishedTemplateId,
      evaluation_mode: "spec_with_tolerance",
    }, "POST", 201);
    assert.equal(tplDraft.spec.tolerance_source, "platform_suggested_confirmed");

    // Fill targets cleanly, leave suggested_tolerance_confirmed false
    const withTargets = (tplDraft.spec.rows as Array<Record<string, unknown>>).slice(0, 2).map((r, idx) => ({
      ...r,
      target_value: 52 + idx * 2,
      human_verified: true,
    }));
    await customer.fetch(`/me/size-charts/${tplDraft.spec.id}`, { rows: withTargets }, "PATCH");

    await customer.fetch(`/me/size-charts/${tplDraft.spec.id}/confirm`, {
      suggested_tolerance_confirmed: false,
    }, "POST", 422);

    const okConf = await customer.fetch(`/me/size-charts/${tplDraft.spec.id}/confirm`, {
      suggested_tolerance_confirmed: true,
    });
    assert.equal(okConf.spec.status, "confirmed");
  });

  await t.test("T35-5: Immutability, revisioning, history reuse across carts & cross-tenant 403", async () => {
    // Confirmed spec cannot be mutated via PATCH or raw SQL
    await customer.fetch(`/me/size-charts/${confirmedSpecId}`, { title: "Mutated Title" }, "PATCH", 409);
    await otherCustomer.fetch(`/me/size-charts/${confirmedSpecId}`, undefined, "GET", 403);
    await otherCustomer.fetch(`/me/size-charts/${confirmedSpecId}/revise`, {}, "POST", 403);

    await assert.rejects(
      pool.query("delete from measurement_spec_versions where id = $1", [confirmedSpecId]),
      (err: { code?: string }) => err.code === "55000",
    );

    const revDraft = await customer.fetch(`/me/size-charts/${confirmedSpecId}/revise`, {}, "POST", 201);
    assert.equal(revDraft.spec.version_no, 2);
    assert.equal(revDraft.spec.status, "draft");
    const revConf = await customer.fetch(`/me/size-charts/${revDraft.spec.id}/confirm`, { confirm_flagged_rows: true });
    assert.equal(revConf.spec.status, "confirmed");

    const v1After = await customer.fetch(`/me/size-charts/${confirmedSpecId}`);
    assert.equal(v1After.spec.status, "superseded");

    const reused = await customer.fetch("/me/size-charts", {
      source_kind: "history_reuse",
      reuse_spec_version_id: revConf.spec.id,
    }, "POST", 201);
    assert.equal(reused.spec.parent_spec_version_id, revConf.spec.id);
    assert.equal(reused.spec.status, "draft");

    // P2-1 regression: Unconfirmed draft specs cannot be reused via history_reuse or branched via /revise
    await customer.fetch("/me/size-charts", {
      source_kind: "history_reuse",
      reuse_spec_version_id: reused.spec.id,
    }, "POST", 409);
    await customer.fetch(`/me/size-charts/${reused.spec.id}/revise`, {}, "POST", 409);
  });

  await t.test("T35-6: Optional purchase materials (OCR candidates, disabled-OCR fallback, zero SKU inference, staff view)", async () => {
    const preHistory = (await pool.query<{ n: number }>("select count(*)::int n from customer_product_history where org_id = $1", [custOrgId])).rows[0].n;
    const prePrice = await customer.fetch(`/me/commerce/carts/${cartId}/reprice`, {});

    const poPng = await renderTextPng([
      "1688 Order No: 202612017777",
      "Supplier: Yiwu Streetwear Factory",
      "Tracking: YT7588990011223",
      "Pullover Hoodie Black L Qty: 3 $18.50",
    ]);
    const poMediaId = await customer.uploadAttachment(poPng, "image/png", "po_screenshot.png");

    const matOcr = await customer.fetch("/me/purchase-materials", {
      service_group_id: groupId,
      material_kind: "screenshot",
      media_id: poMediaId,
      original_filename: "po_screenshot.png",
      run_ocr: true,
    }, "POST", 201);
    assert.equal(matOcr.ocr_failed, false);
    assert.ok(matOcr.warnings.some((w: string) => w.includes("PURCHASE_AMOUNT_NOT_QC_FEE")));
    assert.ok((matOcr.material.extracted_text_candidates ?? []).length >= 2);
    // Candidates must not fabricate SKU mappings
    assert.equal(JSON.stringify(matOcr.material.extracted_text_candidates).includes('"sku_code"'), false);

    // Cross-tenant access denied
    await otherCustomer.fetch(`/me/purchase-materials/${matOcr.material.id}/confirm`, {
      special_notes: "Hack",
    }, "POST", 403);

    const matConf = await customer.fetch(`/me/purchase-materials/${matOcr.material.id}/confirm`, {
      supplier_names: ["Yiwu Streetwear Factory", "Second Supplier Co"],
      platform_order_nos: ["202612017777"],
      tracking_nos: ["YT7588990011223"],
      special_notes: "Two suppliers mixed inside 5 pcs batch",
      apply_hints_to_group: true,
    });
    assert.equal(matConf.material.confirmation_status, "confirmed");

    // Price & history invariant preserved
    const postPrice = await customer.fetch(`/me/commerce/carts/${cartId}/reprice`, {});
    assert.equal(postPrice.summary.total_cents, prePrice.summary.total_cents);
    assert.ok(postPrice.summary.total_cents > 0);
    const postHistory = (await pool.query<{ n: number }>("select count(*)::int n from customer_product_history where org_id = $1", [custOrgId])).rows[0].n;
    assert.equal(postHistory, preHistory);

    // OCR disabled graceful fallback on purchase material
    await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: false, lifecycle_state: "disabled" });
    try {
      const matFb = await customer.fetch("/me/purchase-materials", {
        service_group_id: groupId,
        material_kind: "screenshot",
        media_id: poMediaId,
        customer_note: "Manual note fallback while OCR disabled",
        run_ocr: true,
      }, "POST", 201);
      assert.equal(matFb.ocr_failed, true);
      assert.equal(matFb.ocr_error_code, "OCR_DISABLED");
      assert.equal(matFb.material.confirmation_status, "ocr_failed_manual_fallback");
    } finally {
      await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: true, lifecycle_state: "enabled" });
    }

    // Staff visibility check on linked converted order
    const linkedOrdId = randomUUID();
    await pool.query(
      `insert into orders(id, public_no, org_id, state, revision, created_by)
       values($1, $2, $3, 'awaiting_samples', 1, (select user_id from memberships where org_id=$3 limit 1))`,
      [linkedOrdId, `QC-W35-${randomUUID().slice(0, 6).toUpperCase()}`, custOrgId],
    );
    await pool.query(
      "update commerce_service_groups set converted_order_id = $1 where id = $2 and org_id = $3",
      [linkedOrdId, groupId, custOrgId],
    );

    await customer.fetch(`/staff/orders/${linkedOrdId}/materials-and-specs`, undefined, "GET", 403);
    const staffView = await inspector.fetch(`/staff/orders/${linkedOrdId}/materials-and-specs`);
    assert.ok(staffView.specs.length >= 1);
    assert.ok(staffView.purchase_materials.some((m: { id: string }) => m.id === matConf.material.id));

    // P1-2 + Nit 2 + Nit 4 regressions: Staff (inspector + receiver) & same-org teammate read 200, cross-tenant gets 404
    const receiver = await loginAs("receiving@qcw.test");
    const teammate = await addOrgTeammate(custOrgId, `w35-mate-${randomUUID().slice(0, 6)}@qcw.test`);
    const recvView = await receiver.fetch(`/staff/orders/${linkedOrdId}/materials-and-specs`);
    assert.ok(recvView.specs.length >= 1);

    const matWithUrl = staffView.purchase_materials.find((m: { original_media_url: string | null }) => Boolean(m.original_media_url));
    assert(matWithUrl?.original_media_url, "Expected purchase material media URL");
    const staffMatBytes = await inspector.fetchRaw(String(matWithUrl.original_media_url), 200);
    assert.ok(staffMatBytes.length > 100);
    await teammate.fetchRaw(String(matWithUrl.original_media_url), 200);
    await otherCustomer.fetchRaw(String(matWithUrl.original_media_url), 404);

    const specWithUrl = staffView.specs.find((s: { original_media_url: string | null }) => Boolean(s.original_media_url));
    assert(specWithUrl?.original_media_url, "Expected size chart media URL");
    const staffSpecBytes = await inspector.fetchRaw(String(specWithUrl.original_media_url), 200);
    assert.ok(staffSpecBytes.length > 100);
    await teammate.fetchRaw(String(specWithUrl.original_media_url), 200);
    await otherCustomer.fetchRaw(String(specWithUrl.original_media_url), 404);
  });

  await t.test("T35-7: Deleting a cart service group detaches confirmed specs safely without trigger/NOT NULL failure (P1-1)", async () => {
    const tmpGroup = await customer.fetch(`/me/commerce/carts/${cartId}/service-groups`, {
      group_label: "Disposable Group With Confirmed Spec",
      catalog_product_type_id: catalogProductTypeId,
      service_type: "inspection",
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      preset: "basic",
    }, "POST", 201);
    const tmpGroupId = String(tmpGroup.service_group.id);
    const tmpSpec = await customer.fetch("/me/size-charts", {
      service_group_id: tmpGroupId,
      title: "Temp Group Confirmed Spec",
      source_kind: "manual",
      evaluation_mode: "spec_with_tolerance",
      unit: "cm",
      rows: [
        {
          size_label: "M",
          point_code: "body_length",
          point_label: "Body Length",
          circumference_mode: "linear",
          unit: "cm",
          target_value: 70,
          tolerance_plus: 1,
          tolerance_minus: 1,
        },
      ],
    }, "POST", 201);
    await customer.fetch(`/me/size-charts/${tmpSpec.spec.id}/confirm`, {});

    await customer.fetch(`/me/commerce/carts/${cartId}/service-groups/${tmpGroupId}`, undefined, "DELETE", 200);

    const detached = await customer.fetch(`/me/size-charts/${tmpSpec.spec.id}`);
    assert.equal(detached.spec.status, "confirmed");
    assert.equal(detached.spec.service_group_id, null);
    assert.equal(detached.spec.org_id, custOrgId);
  });
});
