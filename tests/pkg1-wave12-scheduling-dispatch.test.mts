import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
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
const { seedAuthoritativeChinaRegions } = await import("../packages/core/regions-seed");

let inspector2Id = "";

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

  // Create second real inspector account for relay/handover & author immutability verification
  inspector2Id = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, 'Inspector Two', 'zh-CN')", [inspector2Id]);
    const emailRow = (
      await db.query<{ id: string }>(
        `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
         values($1, 'inspector2@qcw.test', 'inspector2@qcw.test'::citext, now(), true, true) returning id`,
        [inspector2Id],
      )
    ).rows[0];
    await addEmailOtpIdentity(db, inspector2Id, emailRow.id);
    await db.query("insert into staff_roles(user_id, role) values($1, 'inspector')", [inspector2Id]);
    await seedAuthoritativeChinaRegions(db, { includeTownships: false });
  });

  await pool.query("delete from verification_challenges where target_email::text = any($1::text[])", [
    ["admin", "receiving", "inspector", "inspector2", "reviewer", "customer"].map((n) => n + "@qcw.test"),
  ]);
});

after(() => pool.end());

const { archivedOrderScenario } = await import("./_helpers/archived-orders");

class Client {
  readonly replayHistoricalOrder = archivedOrderScenario(() => this.jar.get("session"), this.fetch.bind(this));
  jar = new Map<string, string>();
  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected: number | number[] = 200, key = randomUUID()) {
    const headers: Record<string, string> = { origin };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (body !== undefined) {
      headers["idempotency-key"] = key;
      if (!(body instanceof FormData)) headers["content-type"] = "application/json";
      const csrf = this.jar.get("qcw_csrf");
      if (csrf) headers["x-csrf-token"] = csrf;
    }
    const cleanPath = path.split("?")[0]!;
    const res = await handle(
      new Request(origin + "/api/v1" + path, {
        method,
        headers,
        body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
      }),
      cleanPath,
    );
    for (const raw of res.headers.getSetCookie()) {
      const m = raw.match(/^([^=]+)=([^;]*)/);
      if (m) this.jar.set(m[1], m[2]);
    }
    const data = await res.json();
    if (Array.isArray(expected)) assert(expected.includes(res.status), path + " " + res.status + " " + JSON.stringify(data));
    else assert.equal(res.status, expected, path + " " + JSON.stringify(data));
    return data;
  }
  async loginOtp(email: string) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    return this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
  }
  async photo(kind: string) {
    const b = await sharp({ create: { width: 100, height: 80, channels: 3, background: "#11736d" } }).png().toBuffer();
    const f = new FormData();
    f.set("photo", new Blob([new Uint8Array(b)], { type: "image/png" }), "proof.png");
    f.set("kind", kind);
    return (await this.fetch("/staff/media", f, "POST", 201)).id;
  }
}

async function createReadyInspectionTask(customer: Client, receiver: Client, receivingBinId?: string) {
  const { terms } = await customer.fetch("/public/terms");
  const offer = (await customer.fetch("/catalog")).offers.find((o: { sku_code: string }) => o.sku_code === "apparel-inspection-1");
  const draft = await customer.replayHistoricalOrder("/orders", { lines: [{ category_id: offer.category_id, offer_id: offer.offer_id, quantity: 1 }] }, "POST", 201);
  const quote = await customer.replayHistoricalOrder(`/orders/${draft.id}/quotes`, { revision: draft.revision }, "POST", 201);
  const ack = { scope_notice: true, samples_not_batch: true, seller_refund_is_mine: true, no_certification: true, restricted_items: true };
  const submitted = await customer.replayHistoricalOrder(`/orders/${draft.id}/submit`, {
    revision: draft.revision,
    quote_id: quote.id,
    terms_version_ids: terms.map((t: { id: string }) => t.id),
    acknowledgements: ack,
  });
  const checkout = await customer.fetch(`/charges/${submitted.charge.charge_item_id}/checkout`, { quote_revision: quote.revision });
  await customer.fetch(`/checkout/demo/${checkout.attempt_id}`, {});

  const addr = await customer.fetch("/me/receiving-address");
  const trackingNo = "ZT" + randomUUID().slice(0, 8).toUpperCase();
  const advice = await customer.fetch(
    "/me/parcels",
    { address_id: addr.warehouse_address.id, carrier_code: "zto", tracking_no: trackingNo },
    "POST",
    201,
  );
  const pkg = await receiver.fetch(
    "/staff/intake/check-in",
    {
      tracking_no: trackingNo,
      advice_id: advice.id,
      carrier_code: "zto",
      outer_media_ids: [await receiver.photo("intake_outer")],
      ...(receivingBinId ? { location_id: receivingBinId } : {}),
    },
    "POST",
    201,
  );
  const bin = receivingBinId ?? (await receiver.fetch("/staff/desk")).locations.find((l: { code: string }) => l.code === "R-01").id;
  const createdItems = await receiver.fetch(
    `/staff/packages/${pkg.id}/items`,
    { revision: pkg.revision, items: [{ code: "S" + randomInt(10000, 99999), location_id: bin }] },
    "POST",
    201,
  );
  if (receivingBinId) {
    assert.equal(createdItems.item_ids.length, 1);
    const counted = await receiver.fetch(
      `/staff/receiving/packages/${pkg.id}/unpack`,
      { revision: createdItems.revision, complete_unpack: true },
      "POST",
      201,
    );
    assert.equal(counted.unpack_status, "contents_mapped");
    assert.equal(counted.physical_units_created, 0, "Finishing the count must not duplicate the item.");
  }
  const expItem = (
    await pool.query<{ id: string; order_line_id: string }>(
      "select e.id, e.order_line_id from expected_items e join order_lines l on l.id = e.order_line_id where l.order_id = $1 limit 1",
      [draft.id],
    )
  ).rows[0];
  await receiver.fetch(`/staff/items/${createdItems.item_ids[0]}/assign`, {
    revision: 1,
    order_line_id: expItem.order_line_id,
    expected_item_id: expItem.id,
    evidence_ids: [await receiver.photo("label_photo")],
  });
  const taskRow = (
    await pool.query<{ id: string; revision: number }>(
      "select id, revision from inspection_tasks where order_line_id = $1 limit 1",
      [expItem.order_line_id],
    )
  ).rows[0];
  return { orderId: draft.id, taskId: taskRow.id, taskRevision: taskRow.revision };
}

test("TASK-184: shifts, skill-scoped assignment, task lease, handover keeping historical author immutable, late-evidence quarantine & emergency revocation", async () => {
  const admin = new Client();
  await admin.loginOtp("admin@qcw.test");
  const receiver = new Client();
  await receiver.loginOtp("receiving@qcw.test");
  const inspector1 = new Client();
  await inspector1.loginOtp("inspector@qcw.test");
  const inspector2 = new Client();
  await inspector2.loginOtp("inspector2@qcw.test");
  const reviewer = new Client();
  await reviewer.loginOtp("reviewer@qcw.test");
  const customer = new Client();
  await customer.loginOtp("customer@qcw.test");

  const inspector1Id = (
    await pool.query<{ id: string }>(
      "select u.id from users u join user_emails e on e.user_id = u.id where e.normalized_email = 'inspector@qcw.test' limit 1",
    )
  ).rows[0].id;

  // Create warehouse & active Type B workstation
  const nanshan = (await admin.fetch("/regions/search?q=440305")).items[0];
  const snap = await admin.fetch(
    "/addresses/snapshots",
    {
      purpose: "warehouse_receiving",
      recipient_name: "调度测试仓收货组",
      contact_phone_raw: "13800138999",
      county_region_id: nanshan.id,
      detail_address: "南山科技园调度中心1楼",
    },
    "POST",
    201,
  );
  const wh = await admin.fetch(
    "/staff/warehouses",
    { warehouse_code: "SZ-DISP-01", name_zh: "南山调度测试仓", name_en: "Nanshan Dispatch Hub", receiving_address_snapshot_id: snap.id },
    "POST",
    201,
  );
  await admin.fetch(
    `/staff/warehouses/${wh.id}/zones`,
    { zone_code: "INP", name_zh: "质检区", name_en: "Inspection Zone", zone_type: "in_progress" },
    "POST",
    201,
  );
  await admin.fetch(
    `/staff/warehouses/${wh.id}/controls`,
    { status: "active", accept_new_orders: true, accept_inbound_transit: true, allow_fulfillment: true, allow_dispatch: true },
    "PATCH",
  );
  const wsB1 = (
    await admin.fetch(
      "/staff/workstations",
      {
        warehouse_id: wh.id,
        station_code: "SZ-DISP-B01",
        station_type: "B_inspection_shoot",
        name_zh: "B类调度工位1",
        name_en: "Dispatch Station B1",
        required_device_roles: ["camera"],
      },
      "POST",
      201,
    )
  ).workstation;
  const wsB2 = (
    await admin.fetch(
      "/staff/workstations",
      {
        warehouse_id: wh.id,
        station_code: "SZ-DISP-B02",
        station_type: "B_inspection_shoot",
        name_zh: "B类调度工位2",
        name_en: "Dispatch Station B2",
        required_device_roles: ["camera"],
      },
      "POST",
      201,
    )
  ).workstation;

  // Create a real paid inspection task
  const { orderId, taskId } = await createReadyInspectionTask(customer, receiver);

  // Open order_blocks prevents manual dispatch bypass (409)
  const blockId = randomUUID();
  await pool.query(
    "insert into order_blocks(id, order_id, reason, object_key, opened_at) values($1, $2, 'scope_change', $3, now())",
    [blockId, orderId, blockId],
  );
  await admin.fetch(
    "/staff/dispatch/work-items",
    {
      warehouse_id: wh.id,
      task_domain: "inspection",
      source_entity_id: taskId,
      inspection_task_id: taskId,
      required_role: "inspector",
      required_skill_code: "apparel_macro",
      priority: 10,
    },
    "POST",
    409,
  );
  await admin.fetch(
    "/staff/dispatch/work-items",
    {
      warehouse_id: wh.id,
      task_domain: "qa_review",
      source_entity_id: `qa:${taskId}`,
      inspection_task_id: taskId,
      required_role: "reviewer",
      priority: 10,
    },
    "POST",
    409,
  );
  await pool.query("update order_blocks set resolved_at = now() where id = $1", [blockId]);

  // This existing workflow receives into the legacy unbound R-01 location. A
  // one-warehouse account may not turn "unknown" into its own authorization.
  const { inspectionTaskWarehouse } = await import("../packages/core/inspection-queue");
  const authority = () => transaction(db => inspectionTaskWarehouse(db, taskId));
  assert.equal(await authority(), null);
  await pool.query(
    `insert into staff_profiles(user_id, employee_no, work_email, employment_status, account_security_status,
       preferred_locale, allowed_warehouse_ids)
     select user_id, 'W12-SCOPED', original_email, 'active', 'active', 'zh-CN', array[$1::text]
     from user_emails where normalized_email='receiving@qcw.test'`, [wh.id],
  );
  const guarded = await receiver.fetch("/staff/dispatch/work-items", {
    warehouse_id: wh.id, task_domain: "inspection", source_entity_id: taskId,
    inspection_task_id: taskId, required_role: "inspector",
  }, "POST", 403);
  assert.equal(guarded.error.code, "WAREHOUSE_SCOPE_DENIED");
  assert.equal(await authority(), null);
  const wi = (
    await admin.fetch(
      "/staff/dispatch/work-items",
      {
        warehouse_id: wh.id,
        task_domain: "inspection",
        source_entity_id: taskId,
        inspection_task_id: taskId,
        required_role: "inspector",
        required_skill_code: "apparel_macro",
        priority: 10,
      },
      "POST",
      201,
    )
  ).work_item;

  assert.equal(await authority(), wh.id);
  const other = await admin.fetch("/staff/warehouses", {
    warehouse_code: "SZ-DISP-02", name_zh: "隔离异仓", name_en: "Separate dispatch hub", receiving_address_snapshot_id: snap.id,
  }, "POST", 201);
  await admin.fetch(`/staff/warehouses/${other.id}/zones`, {
    zone_code: "OTHER", name_zh: "复核区", name_en: "Verification", zone_type: "in_progress",
  }, "POST", 201);
  await admin.fetch(`/staff/warehouses/${other.id}/controls`, { status: "active", allow_fulfillment: true }, "PATCH");
  const mismatch = await admin.fetch("/staff/dispatch/work-items", {
    warehouse_id: other.id, task_domain: "qa_review", source_entity_id: `qa:${taskId}`,
    inspection_task_id: taskId, required_role: "reviewer", priority: 1,
  }, "POST", 403);
  assert.equal(mismatch.error.code, "WAREHOUSE_SCOPE_DENIED");
  assert.equal(await authority(), wh.id);
  assert.deepEqual((await pool.query("select warehouse_id, priority from inspection_tasks where id=$1", [taskId])).rows,
    [{ warehouse_id: wh.id, priority: 10 }]);
  assert.deepEqual((await pool.query("select id from dispatch_work_items where inspection_task_id=$1", [taskId])).rows,
    [{ id: wi.id }]);

  // Assignment fails before skill certification (409 MISSING_REQUIRED_SKILL)
  await admin.fetch(
    `/staff/dispatch/work-items/${wi.id}/assign`,
    { assignee_id: inspector1Id, workstation_id: wsB1.id, reason: "Test before skill grant" },
    "POST",
    409,
  );

  // Reviewer certifies both inspectors
  await reviewer.fetch("/staff/inspector-skills", { user_id: inspector1Id, skill_code: "apparel_macro", status: "active" }, "PUT");
  await reviewer.fetch("/staff/inspector-skills", { user_id: inspector2Id, skill_code: "apparel_macro", status: "active" }, "PUT");

  // Schedule today's shifts; marking inspector2 on_leave blocks assignment
  const today = (
    await pool.query<{ d: string }>(
      "select (now() at time zone timezone)::date::text as d from warehouses where id = $1",
      [wh.id],
    )
  ).rows[0].d;
  await admin.fetch(
    "/staff/shifts",
    {
      warehouse_id: wh.id,
      user_id: inspector1Id,
      workstation_id: wsB1.id,
      shift_date: today,
      shift_code: "DAY-A",
      start_time: "09:00",
      end_time: "18:00",
      available_minutes: 480,
      role_scope: ["inspector"],
      status: "scheduled",
    },
    "PUT",
  );
  const shift2 = (
    await admin.fetch(
      "/staff/shifts",
      {
        warehouse_id: wh.id,
        user_id: inspector2Id,
        workstation_id: wsB2.id,
        shift_date: today,
        shift_code: "DAY-A",
        start_time: "09:00",
        end_time: "18:00",
        available_minutes: 480,
        role_scope: ["inspector"],
        status: "on_leave",
      },
      "PUT",
    )
  ).shift;
  const unavailable = await admin.fetch(
    `/staff/dispatch/work-items/${wi.id}/assign`,
    { assignee_id: inspector2Id, workstation_id: wsB2.id },
    "POST",
    409,
  );
  assert.equal(unavailable.error.code, "STAFF_ON_LEAVE");
  await admin.fetch(`/staff/shifts/${shift2.id}/status`, { status: "scheduled" }, "PATCH");

  // Supervisor assigns to inspector1 (sends task.assigned notification)
  await admin.fetch(
    `/staff/dispatch/work-items/${wi.id}/assign`,
    { assignee_id: inspector1Id, workstation_id: wsB1.id, reason: "Initial priority assignment" },
    "POST",
  );
  assert((await inspector1.fetch("/staff/me/notifications")).notifications.some((n: { template: string }) => n.template === "task.assigned"));

  // Inspector1 claims execution lease; inspector2 blocked on both dispatch lease & direct startTask
  const lease1 = await inspector1.fetch(`/staff/dispatch/work-items/${wi.id}/leases`, { duration_minutes: 120 }, "POST", 201);
  assert.equal(lease1.execution_generation, 1);
  await inspector2.fetch(`/staff/dispatch/work-items/${wi.id}/leases`, { duration_minutes: 120 }, "POST", 403);
  const preStartView = await inspector2.fetch(`/staff/inspection-tasks/${taskId}`);
  await inspector2.fetch(`/staff/inspection-tasks/${taskId}/start`, { revision: preStartView.revision }, "POST", 403);

  // Inspector1 starts real inspection task & records attempt 1 measurement
  const taskView = await inspector1.fetch(`/staff/inspection-tasks/${taskId}`);
  const started = await inspector1.fetch(`/staff/inspection-tasks/${taskId}/start`, { revision: taskView.revision });
  const r1 = await inspector1.fetch(
    `/staff/inspection-tasks/${taskId}/results`,
    {
      revision: started.revision,
      results: [
        {
          item_key: "width",
          component: "main",
          attempt: 1,
          status: "RECORDED",
          typed_value: 48.2,
          unit: "cm",
          method: "Measure laid flat without stretching",
          is_final: true,
          evidence_ids: [await inspector1.photo("shot")],
        },
      ],
    },
    "PUT",
  );

  const {resolvePortalRoute,canOpenStaffPage,staffTabs}=await import("../packages/core/portal-routes");
  const h24="/wh/shift-handover";
  const route=resolvePortalRoute(h24)!;
  assert.equal(route.view,"warehouse-shift-handover");
  for(const role of ["warehouse_admin","inspector","receiver","reviewer","super_admin","support","finance"]) {
    const allowed=!["support","finance"].includes(role);
    assert.equal(canOpenStaffPage(h24,route,[role]),allowed);
    assert.equal(staffTabs("warehouse",[role]).some(([url])=>url===h24),allowed);
  }
  const desk="/staff/dispatch/shift-handover?warehouse_id="+wh.id;
  const {shiftHandoverEntry}=await import("../app/warehouse-shift-entry");
  const link=shiftHandoverEntry(new URLSearchParams({warehouse_id:wh.id.toUpperCase(),work_item_id:wi.id,page:"99",extra:"omit"}));
  assert.equal(link,`warehouse_id=${wh.id}&work_item_id=${wi.id}`);
  assert.equal(shiftHandoverEntry(new URLSearchParams({work_item_id:wi.id})), "");
  assert.equal(shiftHandoverEntry(new URLSearchParams({warehouse_id:wh.id,work_item_id:"not-a-task"})), `warehouse_id=${wh.id}`);
  assert.equal((await admin.fetch("/staff/dispatch/shift-handover?"+link)).detail.id,wi.id);
  await customer.fetch(desk,undefined,"GET",403);
  await admin.fetch("/staff/dispatch/shift-handover?warehouse_id="+randomUUID(),undefined,"GET",404);
  const pre=await inspector1.fetch(desk);
  assert.equal(pre.detail.id,wi.id);
  assert.equal(pre.detail.preflight.active_leases,1);
  assert.ok(pre.detail.preflight.attempts.length);
  assert.equal(pre.detail.staff.some((s:{id:string})=>s.id===inspector2Id),true);
  assert.equal((await inspector2.fetch(desk)).tasks.rows.length,0);
  await inspector2.fetch(desk+"&work_item_id="+wi.id,undefined,"GET",404);
  await admin.fetch(`/staff/dispatch/work-items/${wi.id}/handovers`,
    {to_user_id:inspector2Id,expected_generation:99,reason:"stale preflight"},"POST",409);
  const savedResults = async () => (await pool.query(
    "select * from inspection_results where task_id=$1 order by id", [taskId],
  )).rows;
  const beforeHandover = await savedResults();
  assert.equal(beforeHandover.length, pre.detail.preflight.result_count);
  assert.ok(beforeHandover.some(r => r.recorded_by === inspector1Id && r.item_key === "width"));
  // Supervisor initiates relay handover from inspector1 -> inspector2
  const ho = (
    await admin.fetch(
      `/staff/dispatch/work-items/${wi.id}/handovers`,
      { to_user_id: inspector2Id, to_workstation_id: wsB2.id, handover_type: "relay", reason: "Shift rotation relay" },
      "POST",
      201,
    )
  ).handover;
  assert.equal(ho.from_generation, 1);
  assert.equal(ho.to_generation, 2);
  assert.equal(ho.preflight_snapshot.saved_inspection_results_count >= 1, true);

  // While paused/handover_pending, inspector1 cannot record further results (TASK_PAUSED)
  await inspector1.fetch(
    `/staff/inspection-tasks/${taskId}/results`,
    {
      revision: r1.revision,
      results: [
        {
          item_key: "width",
          component: "main",
          attempt: 2,
          status: "RECORDED",
          typed_value: 48.3,
          unit: "cm",
          method: "Measure laid flat without stretching",
          is_final: true,
        },
      ],
    },
    "PUT",
    409,
  );

  // Wrong operator cannot accept handover; inspector2 accepts & claims generation-2 lease
  await inspector1.fetch(`/staff/dispatch/handovers/${ho.id}/accept`, {}, "POST", 403);
  const incoming=await inspector2.fetch(desk);
  assert.equal(incoming.detail.can_accept,true);
  assert.equal(incoming.detail.target_station,wsB2.station_code);
  assert.equal(incoming.detail.preflight.active_leases,0);
  const scannedCodes=ho.preflight_snapshot.objects.map((o:{code:string})=>o.code);
  assert.ok(scannedCodes.length);
  await inspector2.fetch(`/staff/dispatch/handovers/${ho.id}/accept`, {}, "POST",409);
  await inspector2.fetch(`/staff/dispatch/handovers/${ho.id}/accept`, {scanned_codes:["OTHER-BOX"]}, "POST",409);
  await inspector2.fetch(`/staff/dispatch/handovers/${ho.id}/accept`, { notes: "Accepted station B2 relay", scanned_codes:scannedCodes });
  await inspector2.fetch(`/staff/dispatch/handovers/${ho.id}/accept`, {scanned_codes:scannedCodes}, "POST",409);
  const lease2 = await inspector2.fetch(`/staff/dispatch/work-items/${wi.id}/leases`, { duration_minutes: 120 }, "POST", 201);
  assert.equal(lease2.execution_generation, 2);
  assert.equal((await inspector1.fetch(desk)).tasks.rows.length,0);
  const updatedShift=await inspector2.fetch(desk);
  assert.equal(updatedShift.history[0].status,"accepted");
  assert.equal(updatedShift.detail.current_assignee_id,inspector2Id);
  assert.deepEqual(await savedResults(), beforeHandover, "Reception cannot rewrite any result, original author, value or attempt");

  // Both from/to operators received handover notification
  assert((await inspector2.fetch("/staff/me/notifications")).notifications.some((n: { template: string }) => n.template === "task.handed_over"));

  // Inspector2 CANNOT overwrite inspector1's attempt 1 (HISTORICAL_AUTHOR_IMMUTABLE); records attempt 2 cleanly
  const viewAfterHo = await inspector2.fetch(`/staff/inspection-tasks/${taskId}`);
  await inspector2.fetch(
    `/staff/inspection-tasks/${taskId}/results`,
    {
      revision: viewAfterHo.revision,
      results: [
        {
          item_key: "width",
          component: "main",
          attempt: 1,
          status: "RECORDED",
          typed_value: 49.0,
          unit: "cm",
          method: "Measure laid flat without stretching",
          is_final: true,
        },
      ],
    },
    "PUT",
    409,
  );
  await inspector2.fetch(
    `/staff/inspection-tasks/${taskId}/results`,
    {
      revision: viewAfterHo.revision,
      results: [
        {
          item_key: "width",
          component: "main",
          attempt: 2,
          status: "RECORDED",
          typed_value: 48.5,
          unit: "cm",
          method: "Measure laid flat without stretching",
          is_final: true,
        },
      ],
    },
    "PUT",
  );

  // Verify attempt 1 preserved inspector1 as author & DB trigger prevents direct author overwrite
  const authors = (
    await pool.query<{ attempt: number; recorded_by: string }>(
      "select attempt, recorded_by from inspection_results where task_id = $1 and item_key = 'width' order by attempt",
      [taskId],
    )
  ).rows;
  assert.equal(authors.length, 2);
  assert.equal(authors[0].attempt, 1);
  assert.equal(authors[0].recorded_by, inspector1Id);
  assert.equal(authors[1].attempt, 2);
  assert.equal(authors[1].recorded_by, inspector2Id);

  await assert.rejects(
    pool.query("update inspection_results set recorded_by = $2 where task_id = $1 and item_key = 'width' and attempt = 1", [
      taskId,
      inspector2Id,
    ]),
    /HISTORICAL_AUTHOR_IMMUTABLE/,
  );

  // Late-evidence boundary: current active lease returns 200; unrelated user forging token gets 403;
  // stale generation-1 submission from inspector1 goes to late_evidence_quarantine (202) preserving captured_by = inspector1Id
  const evidenceHash = createHash("sha256").update("late-photo-bytes").digest("hex");
  const curSub = await inspector2.fetch("/staff/dispatch/evidence-submit", {
    work_item_id: wi.id,
    lease_token: lease2.lease_token,
    execution_generation: 2,
    evidence_sha256: evidenceHash,
    item_key: "width",
    component: "main",
  });
  assert.equal(curSub.accepted, true);
  assert.equal(curSub.quarantined, false);

  await receiver.fetch(
    "/staff/dispatch/evidence-submit",
    {
      work_item_id: wi.id,
      lease_token: lease1.lease_token,
      execution_generation: 1,
      evidence_sha256: evidenceHash,
    },
    "POST",
    403,
  );

  const lateSub = await inspector1.fetch(
    "/staff/dispatch/evidence-submit",
    {
      work_item_id: wi.id,
      lease_token: lease1.lease_token,
      execution_generation: 1,
      evidence_sha256: evidenceHash,
      item_key: "width",
      component: "main",
    },
    "POST",
    202,
  );
  assert.equal(lateSub.accepted, false);
  assert.equal(lateSub.quarantined, true);
  assert.equal(lateSub.quarantine_reason, "LATE_AFTER_HANDOVER");
  const quarantined = (await admin.fetch(desk)).recovery.rows.find((q:{id:string})=>q.id===lateSub.quarantine_id);
  assert.ok(quarantined);
  assert.equal(quarantined.inspection_task_id, taskId);
  assert.equal(quarantined.public_no, pre.detail.public_no);
  assert.equal(quarantined.item_code, pre.detail.preflight.objects.find((obj:{kind:string})=>obj.kind==="item").code);
  assert.equal(quarantined.quarantine_reason, "LATE_AFTER_HANDOVER");
  assert.ok(!("payload" in quarantined) && !("source_org" in quarantined) && !("source_task" in quarantined));
  assert.equal((await inspector1.fetch(desk)).recovery.rows.length,0);
  assert.equal(lateSub.record.captured_by, inspector1Id);

  // A caller's note may refer to a photo. A reference is not a media decision.
  const note = { evidence_id: randomUUID(), capture_key: "handover-note" };
  const withNote = await inspector1.fetch("/staff/dispatch/evidence-submit", {
    work_item_id: wi.id, lease_token: lease1.lease_token, execution_generation: 1,
    evidence_sha256: evidenceHash, item_key: "width", component: "main", payload: note,
  }, "POST", 202);
  const notePreview = (await admin.fetch(desk)).recovery.rows.find((q:{id:string})=>q.id===withNote.quarantine_id);
  assert.equal(notePreview.kind,"late");
  assert.equal(notePreview.can_accept,true);
  assert.ok(!("payload" in notePreview));
  assert.deepEqual((await pool.query("select payload from late_evidence_quarantine where id=$1",
    [withNote.quarantine_id])).rows[0].payload, { submitted_note: note });
  const sentBack = await admin.fetch(`/staff/dispatch/quarantined-evidence/${withNote.quarantine_id}/resolve`,
    { resolution: "rejected_reshoot", note: "Note reviewed separately" });
  assert.equal(sentBack.quarantined_evidence.resolution_status,"rejected_reshoot");

  // Admin inbox notified; resolve quarantine keeping captured_by immutable; DB trigger rejects captured_by mutation
  assert((await admin.fetch("/staff/me/notifications")).notifications.some((n: { template: string }) => n.template === "task.late_evidence_quarantined"));
  const resolved = (
    await admin.fetch(`/staff/dispatch/quarantined-evidence/${lateSub.quarantine_id}/resolve`, {
      resolution: "accepted_preserving_author",
      note: "Verified authentic delayed capture from Station B1",
    })
  ).quarantined_evidence;
  assert.equal(resolved.captured_by, inspector1Id);
  assert.equal(resolved.resolution_status, "accepted_preserving_author");
  assert.equal((await admin.fetch(desk)).recovery.rows.some((q:{id:string})=>q.id===lateSub.quarantine_id),false);
  await assert.rejects(
    pool.query("update late_evidence_quarantine set captured_by = $2 where id = $1", [lateSub.quarantine_id, inspector2Id]),
    /HISTORICAL_AUTHOR_IMMUTABLE/,
  );

  // Emergency staff lease revocation immediately revokes inspector2 active lease, bumps generation, pauses task & notifies
  const emergency = await admin.fetch(`/staff/dispatch/staff/${inspector2Id}/revoke-leases`, {
    reason: "Emergency sudden leave suspension",
  });
  assert.equal(emergency.revoked_count, 1);
  assert((await inspector2.fetch("/staff/me/notifications")).notifications.some((n: { template: string }) => n.template === "task.lease_revoked"));

  // Finding 3-6 regressions:
  // 1) Unknown device_id rejected cleanly (404) & invalid HH:MM shift time rejected (422)
  await inspector1.fetch(
    "/staff/dispatch/evidence-submit",
    {
      work_item_id: wi.id,
      lease_token: lease1.lease_token,
      execution_generation: 1,
      evidence_sha256: evidenceHash,
      device_id: randomUUID(),
    },
    "POST",
    404,
  );
  await admin.fetch(
    "/staff/shifts",
    {
      warehouse_id: wh.id,
      user_id: inspector1Id,
      shift_date: today,
      shift_code: "BAD-TIME",
      start_time: "99:99",
      end_time: "18:00",
      available_minutes: 480,
    },
    "PUT",
    422,
  );

  // 2) Finding 3+4 recovery: reassign preserves initial planned_assignee_id, then pending handover cancelled cleanly recovers from deadlock
  await admin.fetch(`/staff/dispatch/work-items/${wi.id}/resume`, {});
  const hoPending = (
    await admin.fetch(
      `/staff/dispatch/work-items/${wi.id}/handovers`,
      { to_user_id: inspector1Id, to_workstation_id: wsB1.id, handover_type: "reassign", reason: "Attempt return to station 1" },
      "POST",
      201,
    )
  ).handover;
  const cancelledHo = await admin.fetch(`/staff/dispatch/handovers/${hoPending.id}/cancel`, { reason: "Cancel pending handover recovery test" });
  assert.equal(cancelledHo.work_item.dispatch_status, "assigned");
  const wiDb = (
    await pool.query<{ planned_assignee_id: string }>(
      "select planned_assignee_id from dispatch_work_items where id = $1",
      [wi.id],
    )
  ).rows[0];
  assert.equal(wiDb.planned_assignee_id, inspector1Id);

  // The real account status action protects security without pretending
  // that operations handover or employment archiving is complete.
  const beforeDisable = await inspector2.fetch(`/staff/dispatch/work-items/${wi.id}/leases`, { duration_minutes:120 }, "POST", 201);
  const nextWork = (await admin.fetch("/staff/dispatch/work-items", {
    warehouse_id:wh.id, task_domain:"stocktake", source_entity_id:`synthetic-pending-${randomUUID()}`, required_role:"inspector",
  }, "POST", 201)).work_item;
  await admin.fetch(`/staff/dispatch/work-items/${nextWork.id}/assign`, {assignee_id:inspector2Id});
  const unassigned = (await admin.fetch("/staff/dispatch/work-items", {
    warehouse_id:wh.id, task_domain:"stocktake", source_entity_id:`synthetic-unassigned-${randomUUID()}`, required_role:"inspector",
  }, "POST", 201)).work_item;
  const secur = `/staff/users/${inspector2Id.toUpperCase()}/status`;
  await receiver.fetch(secur, {status:"disabled",reason:"No authority to disable"}, "POST",403);
  const baseline = await savedResults();
  const pendingResume = (await admin.fetch("/staff/dispatch/work-items", {
    warehouse_id:wh.id, task_domain:"stocktake", source_entity_id:`synthetic-resume-${randomUUID()}`, required_role:"inspector",
  }, "POST", 201)).work_item;
  await admin.fetch(`/staff/dispatch/work-items/${pendingResume.id}/assign`, {assignee_id:inspector2Id});
  await admin.fetch(`/staff/dispatch/work-items/${pendingResume.id}/pause`, {reason:"Scheduled pause"});
  const [disabled, resumed] = await Promise.all([
    admin.fetch(secur, {status:"disabled",reason:"Synthetic device lost"}),
    admin.fetch(`/staff/dispatch/work-items/${pendingResume.id}/resume`, {}, "POST", [200,409]),
  ]);
  assert.equal(disabled.status,"disabled");
  assert(resumed.work_item?.dispatch_status==="assigned"||resumed.error?.code==="STAFF_INACTIVE");
  await inspector2.fetch("/staff/desk", undefined, "GET", 401);
  await inspector2.fetch(`/staff/dispatch/work-items/${wi.id}/leases`, {duration_minutes:120}, "POST", 401);
  const leasesAfter = await pool.query("select status, end_reason from task_execution_leases where id=$1",[beforeDisable.lease.id]);
  assert.deepEqual(leasesAfter.rows,[{status:"revoked",end_reason:"staff_security_disabled"}]);
  const queue = `/staff/dispatch/work-items?warehouse_id=${wh.id}`;
  const held = (await admin.fetch(queue+"&dispatch_status=paused")).work_items;
  for (const id of [wi.id,nextWork.id]) {
    const item=held.find((entry:{id:string})=>entry.id===id);
    assert.equal(item.current_assignee_id,inspector2Id,"Work remains linked to its actual last custodian");
    assert.equal(item.pause_reason,"staff_security_disabled");
  }
  assert(held.some((entry:{id:string;execution_generation:number})=>entry.id===wi.id && entry.execution_generation===beforeDisable.execution_generation+1));
  assert(held.some((entry:{id:string})=>entry.id===pendingResume.id),"Concurrent resume cannot outlive account disable");
  assert((await admin.fetch(queue+"&dispatch_status=queued")).work_items.some((entry:{id:string})=>entry.id===unassigned.id));
  await admin.fetch(`/staff/dispatch/work-items/${nextWork.id}/resume`, {}, "POST",409);
  await admin.fetch(`/staff/dispatch/work-items/${unassigned.id}/assign`, {assignee_id:inspector2Id}, "POST",409);
  assert.deepEqual(await savedResults(),baseline,"Security hold does not reattribute historical inspections");
  const archived = await pool.query("select 1 from account_security_events where user_id=$1 and kind='staff_offboarded'",[inspector2Id]);
  assert.equal(archived.rowCount,0);
  await admin.fetch(`/staff/dispatch/work-items/${unassigned.id}/assign`, {assignee_id:inspector1Id});

  // A normal direct inspection can begin before the dispatcher registers it.
  // Registration must inherit its current real operator and cannot create a second lease.
  // The receiver is now scoped to wh. Give subsequent receipts their own
  // authorized bin without changing the first task's unbound R-01 history.
  const receivingBinId = randomUUID();
  await pool.query(
    `insert into storage_locations (id, code, zone, capacity, active, warehouse_id)
     values ($1, 'W12-RECV', 'receiving', 10, true, $2)`,
    [receivingBinId, wh.id],
  );
  const direct = await createReadyInspectionTask(customer, receiver, receivingBinId);
  assert.equal(await transaction(db => inspectionTaskWarehouse(db, direct.taskId)), wh.id);
  assert.equal((await pool.query("select 1 from dispatch_work_items where inspection_task_id=$1",[direct.taskId])).rowCount,0);
  const qaRequest = {
    warehouse_id:wh.id,task_domain:"qa_review",source_entity_id:`qa:${direct.taskId}`,required_role:"reviewer",
  };
  const wrongBefore = await admin.fetch("/staff/dispatch/work-items",
    {...qaRequest,inspection_task_id:direct.taskId},"POST",409);
  assert.equal(wrongBefore.error.code,"INSPECTION_CUSTODY_DOMAIN_MISMATCH");
  const standaloneQa = await admin.fetch("/staff/dispatch/work-items", qaRequest,"POST",201);
  assert.equal(standaloneQa.work_item.inspection_task_id,null);
  const startedDirect=await inspector1.fetch(`/staff/inspection-tasks/${direct.taskId}/start`,{revision:direct.taskRevision});
  assert.equal(startedDirect.state,"IN_PROGRESS");
  const wrongDomain = await admin.fetch("/staff/dispatch/work-items", {
    ...qaRequest,source_entity_id:`qa-after:${direct.taskId}`,inspection_task_id:direct.taskId,
  },"POST",409);
  assert.equal(wrongDomain.error.code,"INSPECTION_CUSTODY_DOMAIN_MISMATCH");
  assert.equal((await pool.query("select 1 from dispatch_work_items where inspection_task_id=$1",[direct.taskId])).rowCount,0);
  const reattached = (await admin.fetch("/staff/dispatch/work-items", {
    warehouse_id:wh.id,task_domain:"inspection",source_entity_id:direct.taskId.toUpperCase(),inspection_task_id:direct.taskId,required_role:"inspector",
  },"POST",201)).work_item;
  assert.equal(reattached.current_assignee_id,inspector1Id);
  assert.equal(reattached.dispatch_status,"in_progress");
  assert.equal((await pool.query("select 1 from task_execution_leases where work_item_id=$1",[reattached.id])).rowCount,0);

  // Historical bad data, not a new QA path: an old dispatcher could attach
  // a QA row to a staffed inspection. The source and labor remain legitimate.
  const legacy = await createReadyInspectionTask(customer, receiver, receivingBinId);
  assert.equal(await transaction(db => inspectionTaskWarehouse(db, legacy.taskId)), wh.id);
  await inspector1.fetch(`/staff/inspection-tasks/${legacy.taskId}/start`,{revision:legacy.taskRevision});
  const legacyLink = (await admin.fetch("/staff/dispatch/work-items", {
    warehouse_id:wh.id,task_domain:"inspection",source_entity_id:legacy.taskId,required_role:"inspector",
  },"POST",201)).work_item;
  await pool.query("update dispatch_work_items set task_domain='qa_review' where id=$1",[legacyLink.id]);
  const snapshotOfLegacy = async () => (await pool.query(
    "select assignee_id,revision,paused_at,execution_generation from inspection_tasks where id=$1",[legacy.taskId])).rows;
  const legacyTaskBefore=await snapshotOfLegacy();
  // Older handover labor may contain both IDs; the wrong row must not
  // let emergency disable modify the real inspection's still-active work.
  await pool.query("update labor_time_events set dispatch_work_item_id=$2 where inspection_task_id=$1 and status='active'",
    [legacy.taskId,legacyLink.id]);
  const legacyLabor = async () => (await pool.query(
    "select id, operator_id, status from labor_time_events where inspection_task_id=$1 order by id",[legacy.taskId])).rows;
  const legacyLaborBefore=await legacyLabor();
  assert(legacyLaborBefore.some(e=>e.status==="active" && e.operator_id===inspector1Id));
  const legacyRejected=await admin.fetch(`/staff/dispatch/work-items/${legacyLink.id}/pause`,
    {reason:"Attempt to pause an old unrelated QA link"},"POST",409);
  assert.equal(legacyRejected.error.code,"INSPECTION_CUSTODY_DOMAIN_MISMATCH");
  assert.deepEqual(await snapshotOfLegacy(),legacyTaskBefore);
  assert.deepEqual(await legacyLabor(),legacyLaborBefore);
  await admin.fetch(`/staff/users/${inspector1Id}/roles`, {roles:[],reason:"Duties removed while custody remains"});
  assert.equal((await pool.query("select 1 from staff_roles where user_id=$1",[inspector1Id])).rowCount,0);
  await admin.fetch(`/staff/users/${inspector1Id}/status`, {status:"disabled",reason:"Synthetic custody escalation"});
  const handoverAfterRoles = (await admin.fetch(queue+"&dispatch_status=paused")).work_items
    .find((entry:{id:string})=>entry.id===unassigned.id);
  assert.equal(handoverAfterRoles.current_assignee_id,inspector1Id);
  assert.equal(handoverAfterRoles.pause_reason,"staff_security_disabled");
  const retained = (await admin.fetch(queue+"&dispatch_status=paused")).work_items.find((entry:{id:string})=>entry.id===reattached.id);
  assert.equal(retained.current_assignee_id,inspector1Id);
  assert.equal((await pool.query("select dispatch_status from dispatch_work_items where id=$1",[legacyLink.id])).rows[0].dispatch_status,"paused");
  assert.deepEqual(await snapshotOfLegacy(),legacyTaskBefore,"Emergency disable can pause the old QA work without rewriting the original task.");
  assert.deepEqual(await legacyLabor(),legacyLaborBefore,"Emergency disable must not infer inspection labor from an unrelated work link.");
});
