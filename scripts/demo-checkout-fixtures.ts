import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export function assertDemoCheckoutEnvironment() {
  const database = new URL(process.env.DATABASE_URL ?? "");
  const isLoopbackHost = ["localhost", "127.0.0.1", "[::1]"].includes(database.hostname);
  const isLocalSocket = database.hostname === "" && Boolean(database.searchParams.get("host")?.startsWith("/"));
  assert((isLoopbackHost || isLocalSocket) &&
    /^\/qcw_(?:test|demo|dev)(?:[a-z0-9_-]*)$/i.test(database.pathname),
    "Checkout fixtures require a local qcw_test, qcw_demo, or qcw_dev database.");
  assert(process.env.QCW_DEMO === "1" && process.env.NODE_ENV !== "production", "Checkout fixtures require local demo mode.");
  return database;
}

export async function seedDemoCheckout() {
  const database = assertDemoCheckoutEnvironment();
  const { appOrigin } = await import("../packages/core/auth");
  const { handle } = await import("../packages/core/http");
  const { pool } = await import("../packages/db");
  const origin = appOrigin();
  const { rows } = await pool.query("select current_database() as name");
  assert.equal(rows[0]?.name, database.pathname.slice(1));

  function client() {
    const cookies = new Map<string, string>();
    return async (path: string, body?: unknown) => {
      const response = await handle(new Request(origin + "/api/v1" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin,
          cookie: [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; "),
          "content-type": "application/json",
          "x-csrf-token": cookies.get("qcw_csrf") ?? "",
          "idempotency-key": randomUUID(),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }), path.split("?")[0]);
      for (const header of response.headers.getSetCookie()) {
        const [pair] = header.split(";");
        const at = pair.indexOf("=");
        cookies.set(pair.slice(0, at), pair.slice(at + 1));
      }
      const result = await response.json();
      assert(response.ok, `${path} returned ${response.status} (${result.error?.code ?? "UNKNOWN"})`);
      return result;
    };
  }

  const edit = client();
  const review = client();
  await edit("/auth/demo/switch", { email: "admin@qcw.test" });
  await review("/auth/demo/switch", { email: "reviewer@qcw.test" });

  await edit("/staff/admin/knowledge/seed-init", {});
  await edit("/staff/admin/measurement-templates/seed-init", {});
  await edit("/staff/admin/pricing/seed-init", {});

  for (const [code, method] of [
    ["measurement_tool", "calibrated_tape_ruler"],
    ["calibrated_scale", "calibrated_digital_scale"],
    ["fabric_gsm_cutter", "calibrated_gsm_cutter"],
  ] as const) {
    const capability = await pool.query<{ id: string; approved_by: string | null }>(
      "select id, approved_by from capabilities where code = $1 and revoked_at is null",
      [code],
    );
    if (!capability.rows[0]?.approved_by) {
      const row = capability.rows[0] ?? await edit("/staff/admin/capabilities", { code, method });
      await review(`/staff/admin/capabilities/${row.id}/approve`, {});
    }
  }

  const note = "Local checkout fixture";
  for (const kind of ["inspection_module", "product_type", "check_item"]) {
    const { items } = await edit(`/staff/admin/knowledge/entities/${kind}`);
    const ids = items.filter((item: { status: string; category_slug: string }) =>
      item.status === "draft" && (kind !== "product_type" || item.category_slug === "apparel"))
      .map((item: { id: string }) => item.id);
    if (ids.length) await review(`/staff/admin/knowledge/entities/${kind}/batch-publish`, {
      ids, public_sellable: true, note,
    });
  }

  const { templates } = await edit("/staff/admin/measurement-templates");
  const templateIds = templates.filter((item: { status: string }) => item.status === "draft")
    .map((item: { id: string }) => item.id);
  if (templateIds.length) await review("/staff/admin/measurement-templates/batch-publish", { ids: templateIds, note });

  const { books } = await edit("/staff/admin/pricing/books");
  const book = books.find((item: { code: string }) => item.code === "apparel_modular_usd");
  assert(book && book.publication_scope !== "production", "Expected a sandbox apparel pricing book.");
  if (["draft", "in_review"].includes(book.status)) {
    await edit(`/staff/admin/pricing/books/${book.id}/submit`, { note });
    await review(`/staff/admin/pricing/books/${book.id}/publish`, { note, publication_scope: "sandbox_acceptance" });
  }

  const customer = client();
  await customer("/auth/demo/switch", { email: "customer@qcw.test" });
  const catalog = await customer("/me/commerce/catalog");
  assert(catalog.pricing_available && !catalog.pricing_book.business_approved &&
    catalog.product_types.some((item: { available_services: string[] }) => item.available_services.includes("inspection")),
    "Expected sandbox products and an effective sandbox price book.");
  console.log(`Sandbox checkout ready with ${catalog.product_types.length} selectable product types.`);
}
