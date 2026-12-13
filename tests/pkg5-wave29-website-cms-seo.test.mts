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
const {
  buildPublicStructuredData,
  listIndexableCmsSitemapRoutes,
  resetFunnelRateLimiter,
} = await import("../packages/core/website-cms");
const { default: robots } = await import("../app/robots");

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
  async loginWithMfa(email: string) {
    const { body: otp } = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const { body: out } = await this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code }, "POST", 200);
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query("update sessions set mfa_at = now() where token_hash = $1", [sha256(cookie)]);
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

  // Seed & publish unified knowledge + pricing book so structured_refs hydration works end-to-end
  const admin = new Client();
  await admin.loginWithMfa("admin@qcw.test");
  await admin.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await admin.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test");
  const { body: ptList } = await admin.fetch("/staff/admin/knowledge/entities/product_type");
  const unpubPts = ptList.items
    .filter((p: { category_slug: string; status: string }) => p.category_slug === "apparel" && p.status !== "published")
    .map((p: { id: string }) => p.id);
  if (unpubPts.length > 0) {
    await reviewer.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
      ids: unpubPts,
      public_sellable: true,
      note: "Publish apparel catalog for Wave 29 CMS structured refs tests",
    }, "POST", 200);
  }
  const { body: booksRes } = await admin.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected seeded apparel_modular_usd pricing book.");
  await admin.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "wave29 seed" }, "POST", 200);
  await reviewer.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "Approve v1 sandbox pricing" }, "POST", 200);
});

after(async () => {
  resetFunnelRateLimiter();
  await pool.end();
});

test("1. Idempotent CMS seeding, RBAC enforcement & public navigation/page projection", async () => {
  const admin = new Client();
  await admin.loginWithMfa("admin@qcw.test");
  const tplAdmin = new Client();
  await tplAdmin.loginWithMfa("inspector@qcw.test"); // inspector + template_admin in demo seed
  const receiver = new Client();
  await receiver.loginWithMfa("receiving@qcw.test"); // receiver + warehouse_admin ONLY
  const customer = new Client();
  await customer.loginWithMfa("customer@qcw.test");
  const visitor = new Client();

  // RBAC: customer and receiver cannot access CMS admin routes; template_admin cannot run seed-init
  await customer.fetch("/staff/admin/website/overview", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/website/overview", undefined, "GET", 403);
  await tplAdmin.fetch("/staff/admin/website/seed-init", {}, "POST", 403);

  // Idempotent seed-init by super_admin
  const { body: seed1 } = await admin.fetch("/staff/admin/website/seed-init", {}, "POST", 201);
  assert(seed1.seeded_pages >= 15, `Expected >= 15 seeded CMS pages, got ${seed1.seeded_pages}`);
  assert(seed1.seeded_media >= 3, `Expected >= 3 seeded public media assets, got ${seed1.seeded_media}`);
  const { body: seed2 } = await admin.fetch("/staff/admin/website/seed-init", {}, "POST", 201);
  assert.equal(seed2.seeded_pages, 0);
  assert.equal(seed2.seeded_media, 0);

  // Overview and pages list accessible to template_admin
  const { body: ov } = await tplAdmin.fetch("/staff/admin/website/overview");
  assert(ov.page_counts.published >= 15);
  const { body: listRes } = await tplAdmin.fetch("/staff/admin/website/pages?search=pricing");
  assert(listRes.pages.some((p: { slug: string }) => p.slug === "/pricing"));

  // Public navigation & page projection work for anonymous visitors in both locales
  const { body: navEn } = await visitor.fetch("/public/cms/navigation?locale=en-US");
  const { body: navZh } = await visitor.fetch("/public/cms/navigation?locale=zh-CN");
  assert(navEn.navigation.header.length >= 3);
  assert(navZh.navigation.header.length >= 3);
  assert.notEqual(navEn.navigation.header[0].label, navZh.navigation.header[0].label);

  // Public pricing page hydrates pricing_ref without leaking L1-L5 internal tier codes
  const { body: pricingPub } = await visitor.fetch("/public/cms/page?path=/pricing&locale=en-US");
  assert.equal(pricingPub.page.slug, "/pricing");
  assert.equal(pricingPub.resolved_refs.pricing_ref.pricing_book_code, "apparel_modular_usd");
  assert.equal(pricingPub.resolved_refs.pricing_ref.inspection_starting_cents, 500);
  assert(!/\bL[1-5]\b/.test(JSON.stringify(pricingPub)), "Public CMS response must not leak L1-L5 tier codes");

  // Public report-guide page includes demonstration_notice
  const { body: rgPub } = await visitor.fetch("/public/cms/page?path=/report-guide&locale=zh-CN");
  assert.equal(rgPub.resolved_refs.demonstration_notice.is_demonstration, true);
  assert(rgPub.resolved_refs.demonstration_notice.label.includes("Demonstration"));
});

test("2. Draft optimistic lock, XSS/CTA sanitization, live stability during in_review & non-author SoD/MFA publish/rollback/archive", async () => {
  const admin = new Client();
  await admin.loginWithMfa("admin@qcw.test");
  const tplAdmin = new Client();
  await tplAdmin.loginWithMfa("inspector@qcw.test");
  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test");
  const visitor = new Client();

  const { body: pagesRes } = await tplAdmin.fetch("/staff/admin/website/pages");
  const faqPage = pagesRes.pages.find((p: { slug: string }) => p.slug === "/faq");
  assert(faqPage, "Expected seeded /faq CMS page");
  const { body: faqDetail } = await tplAdmin.fetch(`/staff/admin/website/pages/${faqPage.id}`);
  const initialRev = Number(faqDetail.page.draft_revision);
  const initialNavEn = String(faqDetail.page.nav_label_en);

  // Optimistic lock mismatch -> 409 VERSION_CONFLICT
  await tplAdmin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/draft`,
    {
      expected_revision: initialRev + 99,
      indexable: true,
      nav_group: faqDetail.page.nav_group,
      nav_order: faqDetail.page.nav_order,
      nav_label_zh: faqDetail.page.nav_label_zh,
      nav_label_en: faqDetail.page.nav_label_en,
      seo_title_zh: faqDetail.page.seo_title_zh,
      seo_title_en: faqDetail.page.seo_title_en,
      seo_description_zh: faqDetail.page.seo_description_zh,
      seo_description_en: faqDetail.page.seo_description_en,
      blocks: faqDetail.page.draft_blocks,
    },
    "PUT",
    409,
  );

  // XSS / script / unsafe CTA href rejected with 422
  await tplAdmin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/draft`,
    {
      expected_revision: initialRev,
      indexable: true,
      nav_group: faqDetail.page.nav_group,
      nav_order: faqDetail.page.nav_order,
      nav_label_zh: faqDetail.page.nav_label_zh,
      nav_label_en: "<script>alert(1)</script>",
      seo_title_zh: faqDetail.page.seo_title_zh,
      seo_title_en: faqDetail.page.seo_title_en,
      seo_description_zh: faqDetail.page.seo_description_zh,
      seo_description_en: faqDetail.page.seo_description_en,
      blocks: faqDetail.page.draft_blocks,
    },
    "PUT",
    422,
  );
  const badCtaBlocks = faqDetail.page.draft_blocks.map((b: Record<string, unknown>, idx: number) =>
    idx === 0 ? { ...b, cta_href: "javascript:alert(1)" } : b,
  );
  await tplAdmin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/draft`,
    {
      expected_revision: initialRev,
      indexable: true,
      nav_group: faqDetail.page.nav_group,
      nav_order: faqDetail.page.nav_order,
      nav_label_zh: faqDetail.page.nav_label_zh,
      nav_label_en: faqDetail.page.nav_label_en,
      seo_title_zh: faqDetail.page.seo_title_zh,
      seo_title_en: faqDetail.page.seo_title_en,
      seo_description_zh: faqDetail.page.seo_description_zh,
      seo_description_en: faqDetail.page.seo_description_en,
      blocks: badCtaBlocks,
    },
    "PUT",
    422,
  );

  // Valid draft edit by template_admin changing nav_label_en & indexable=false (must NOT leak to live site before publish!)
  const updatedBlocks = faqDetail.page.draft_blocks.map((b: Record<string, unknown>, idx: number) =>
    idx === 0
      ? {
          ...b,
          heading_en: "Updated FAQ Heading v2",
          heading_zh: "更新后的常见问题 v2",
        }
      : b,
  );
  const { body: savedDraft } = await tplAdmin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/draft`,
    {
      expected_revision: initialRev,
      indexable: false,
      nav_group: faqDetail.page.nav_group,
      nav_order: faqDetail.page.nav_order,
      nav_label_zh: "草稿未发布标签",
      nav_label_en: "UNPUBLISHED DRAFT NAV",
      seo_title_zh: "常见问题 v2",
      seo_title_en: "FAQ v2 — QC Warehouse",
      seo_description_zh: "更新后的常见问题解答与范围说明。",
      seo_description_en: "Updated FAQ covering inspection scope, pricing, and logistics.",
      blocks: updatedBlocks,
    },
    "PUT",
    200,
  );
  assert.equal(savedDraft.page.draft_revision, initialRev + 1);

  // Submit for review by template_admin
  const submitted = (await tplAdmin.fetch(`/staff/admin/website/pages/${faqPage.id}/submit`, {
    note: "Ready for review", expected_revision: savedDraft.page.draft_revision,
    expected_updated_at: savedDraft.page.updated_at,
  }, "POST", 200)).body.page;
  const reviewBinding=(page:{draft_revision:number;updated_at:string})=>({
    expected_revision:page.draft_revision, expected_updated_at:page.updated_at,
  });

  // P0 Regression Check: While page is 'in_review', public /faq, nav, and sitemap MUST stay live on v1 and NOT leak draft nav or indexable=false
  const { body: liveFaqWhileInReview } = await visitor.fetch("/public/cms/page?path=/faq&locale=en-US");
  assert.equal(liveFaqWhileInReview.page.version, 1);
  assert.equal(liveFaqWhileInReview.page.nav_label, initialNavEn);
  assert.equal(liveFaqWhileInReview.page.indexable, true);
  assert.notEqual(liveFaqWhileInReview.page.blocks[0].heading, "Updated FAQ Heading v2");

  const { body: liveNavWhileInReview } = await visitor.fetch("/public/cms/navigation?locale=en-US");
  const allNavItems = Object.values(liveNavWhileInReview.navigation).flat() as Array<{ slug: string; label: string }>;
  const navFaq = allNavItems.find((i) => i.slug === "/faq");
  assert(navFaq, "/faq must remain in public navigation while draft is in_review");
  assert.equal(navFaq.label, initialNavEn, "Unpublished draft nav_label must not leak to public navigation");

  const sitemapWhileInReview = await listIndexableCmsSitemapRoutes(pool);
  assert(
    sitemapWhileInReview.some((r) => r.slug === "/faq"),
    "/faq must remain in sitemap while v1 is published and draft is in_review",
  );

  // Preview token works with X-Robots-Tag: noindex, nofollow & watermark, expires cleanly (410), invalid returns 404
  const { body: pv } = await tplAdmin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/preview-token`,
    { viewport: "mobile", service_state_sim: "capacity_limited", ttl_minutes: 15 },
    "POST",
    201,
  );
  assert.equal(pv.noindex, true);
  const { body: pvRead, headers: pvHeaders } = await tplAdmin.fetch(`/staff/admin/website/preview/${pv.token}?locale=en-US`);
  assert.equal(pvRead.preview_watermark, true);
  assert.equal(pvRead.viewport, "mobile");
  assert.equal(pvRead.page.blocks[0].heading_en, "Updated FAQ Heading v2");
  assert(pvHeaders.get("x-robots-tag")?.includes("noindex"));
  assert(pvHeaders.get("cache-control")?.includes("no-store"));

  await tplAdmin.fetch("/staff/admin/website/preview/nonexistent_token_1234567890", undefined, "GET", 404);
  await pool.query("update cms_preview_tokens set expires_at = now() - interval '1 minute' where token_hash = $1", [sha256(pv.token)]);
  await tplAdmin.fetch(`/staff/admin/website/preview/${pv.token}`, undefined, "GET", 410);

  // template_admin cannot publish (403); non-author SoD blocks submitter from publishing
  await tplAdmin.fetch(`/staff/admin/website/pages/${faqPage.id}/publish`, {}, "POST", 403);

  // If reviewer edits & submits, reviewer cannot self-publish (403 SOD_CONFLICT)
  await reviewer.fetch(
    `/staff/admin/website/pages/${faqPage.id}/draft`,
    {
      expected_revision: savedDraft.page.draft_revision,
      indexable: true,
      nav_group: faqDetail.page.nav_group,
      nav_order: faqDetail.page.nav_order,
      nav_label_zh: faqDetail.page.nav_label_zh,
      nav_label_en: faqDetail.page.nav_label_en,
      seo_title_zh: "常见问题 v2",
      seo_title_en: "FAQ v2 — QC Warehouse",
      seo_description_zh: "更新后的常见问题解答与范围说明。",
      seo_description_en: "Updated FAQ covering inspection scope, pricing, and logistics.",
      blocks: updatedBlocks,
    },
    "PUT",
    200,
  );
  const currentReview=(await reviewer.fetch(`/staff/admin/website/pages/${faqPage.id}/submit`, { note: "Reviewer edited" }, "POST", 200)).body.page;
  await reviewer.fetch(`/staff/admin/website/pages/${faqPage.id}/publish`, {}, "POST", 403);
  const stalePublish = await admin.fetch(`/staff/admin/website/pages/${faqPage.id}/publish`, reviewBinding(submitted), "POST", 409);
  assert.equal(stalePublish.body.error.code,"VERSION_CONFLICT","Approval of the earlier draft must not publish a new submission");
  const unboundPublish = await admin.fetch(`/staff/admin/website/pages/${faqPage.id}/publish`, {}, "POST", 409);
  assert.equal(unboundPublish.body.error.code,"VERSION_CONFLICT","An independent approver must still identify the reviewed draft");
  assert.equal((await visitor.fetch("/public/cms/page?path=/faq&locale=en-US")).body.page.version,1);

  // P1 Regression Check: Future-scheduled publish by distinct super_admin must NOT expose v2 prematurely
  const futureIso = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  const { body: pubScheduled } = await admin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/publish`,
    { ...reviewBinding(currentReview), note: "Schedule v2 for later", effective_from: futureIso },
    "POST",
    200,
  );
  assert.equal(pubScheduled.published_version.version, 2);
  assert.equal(pubScheduled.scheduled_future, true);

  const plannedVersions = (await reviewer.fetch(`/staff/admin/website/pages/${faqPage.id}`)).body.versions;
  assert.equal(plannedVersions.find((v:{version:number})=>v.version===2)?.rollback_eligible,false);
  assert.equal(plannedVersions.find((v:{version:number})=>v.version===1)?.rollback_eligible,true);
  const earlyRollback = await reviewer.fetch(`/staff/admin/website/pages/${faqPage.id}/rollback`, {
    ...reviewBinding(pubScheduled.page), target_version:2, reason:"Attempt to expose a scheduled draft before its effective time",
  },"POST",409);
  assert.equal(earlyRollback.body.error.code,"INVALID_VERSION_STATE");

  const { body: liveBeforeEffective } = await visitor.fetch("/public/cms/page?path=/faq&locale=en-US");
  assert.equal(liveBeforeEffective.page.version, 1, "Future-scheduled v2 must not become live before effective_from");

  // Publish v3 immediately by super_admin (after tplAdmin submits) -> becomes live
  const nextReview=(await tplAdmin.fetch(`/staff/admin/website/pages/${faqPage.id}/submit`, { note: "Immediate v3" }, "POST", 200)).body.page;
  assert.equal(nextReview.draft_revision,currentReview.draft_revision);
  const staleSubmission=await admin.fetch(`/staff/admin/website/pages/${faqPage.id}/publish`,reviewBinding(currentReview),"POST",409);
  assert.equal(staleSubmission.body.error.code,"VERSION_CONFLICT","The same draft under a new submission must be reviewed again");
  const { body: pubNow } = await admin.fetch(
    `/staff/admin/website/pages/${faqPage.id}/publish`,
    { ...reviewBinding(nextReview), note: "Publish v3 immediately" },
    "POST",
    200,
  );
  assert.equal(pubNow.published_version.version, 3);
  assert.equal(pubNow.scheduled_future, false);

  const { body: liveV3 } = await visitor.fetch("/public/cms/page?path=/faq&locale=en-US");
  assert.equal(liveV3.page.version, 3);
  assert.equal(liveV3.page.blocks[0].heading, "Updated FAQ Heading v2");

  // DB Immutability Trigger: UPDATE and DELETE on cms_page_versions must fail with SQLSTATE 23514
  await assert.rejects(
    () => pool.query("update cms_page_versions set snapshot = '{}'::jsonb where id = $1", [pubNow.published_version.id]),
    (err: { code?: string }) => err.code === "23514",
  );
  await assert.rejects(
    () => pool.query("delete from cms_page_versions where id = $1", [pubNow.published_version.id]),
    (err: { code?: string }) => err.code === "23514",
  );

  // Version Diff between v1 and v3
  const { body: diffRes } = await tplAdmin.fetch(`/staff/admin/website/pages/${faqPage.id}/diff?from=1&to=3`);
  assert(diffRes.diff.changed_fields.includes("blocks"));
  assert(diffRes.diff.changed_fields.includes("seo_title_en"));

  // Rollback to v1 creates immutable v4 with rollback_from_version=1
  const { body: rb } = await reviewer.fetch(
    `/staff/admin/website/pages/${faqPage.id}/rollback`,
    { ...reviewBinding(pubNow.page), target_version: 1, reason: "Revert temporary FAQ update" },
    "POST",
    200,
  );
  assert.equal(rb.published_version.version, 4);
  assert.equal(rb.published_version.rollback_from_version, 1);
  const { body: liveAfterRb } = await visitor.fetch("/public/cms/page?path=/faq&locale=en-US");
  assert.equal(liveAfterRb.page.version, 4);
  assert.notEqual(liveAfterRb.page.blocks[0].heading, "Updated FAQ Heading v2");

  // Core page protection: archiving '/' must fail with 409 CORE_PAGE_PROTECTED
  const homePage = pagesRes.pages.find((p: { slug: string }) => p.slug === "/");
  assert(homePage);
  await admin.fetch(`/staff/admin/website/pages/${homePage.id}/archive`, { reason: "Attempt core archive" }, "POST", 409);

  // Inbound CTA link protection: archiving '/pricing' while other pages link to it must fail with 409 CMS_INBOUND_LINKS_EXIST
  const pricingPage = pagesRes.pages.find((p: { slug: string }) => p.slug === "/pricing");
  assert(pricingPage);
  await admin.fetch(`/staff/admin/website/pages/${pricingPage.id}/archive`, { reason: "Attempt linked page archive" }, "POST", 409);
});

test("CMS saves an incomplete bilingual draft, accepts approved source-matched copy, and protects the public version", async () => {
  const author = new Client();
  await author.loginWithMfa("inspector@qcw.test");
  const reviewer = new Client();
  await reviewer.loginWithMfa("admin@qcw.test");
  const glossaryReviewer = new Client();
  await glossaryReviewer.loginWithMfa("reviewer@qcw.test");
  const visitor = new Client();
  const { body: listing } = await author.fetch("/staff/admin/website/pages");
  const id = listing.pages.find((page:{slug:string}) => page.slug==="/how-it-works").id;
  const endpoint=`/staff/admin/website/pages/${id}`;
  const {body:detail}=await author.fetch(endpoint);
  const draft = {
    expected_revision:Number(detail.page.draft_revision), indexable:detail.page.indexable,
    nav_group:detail.page.nav_group,nav_order:detail.page.nav_order,
    nav_label_zh:"验证仓库流程",nav_label_en:"",
    seo_title_zh:detail.page.seo_title_zh,seo_title_en:detail.page.seo_title_en,
    seo_description_zh:detail.page.seo_description_zh,seo_description_en:detail.page.seo_description_en,
    blocks:detail.page.draft_blocks,structured_refs:detail.page.structured_refs,
  };
  const {body: initialPublic}=await visitor.fetch("/public/cms/page?path=/how-it-works&locale=en-US");
  const {body:saved}=await author.fetch(endpoint+"/draft",draft,"PUT",200);
  assert.equal(saved.page.nav_label_en,"");
  await author.fetch(endpoint+"/submit",{},"POST",422);
  await author.fetch(endpoint+"/translate",{mode:"auto_missing",expected_revision:draft.expected_revision},"POST",409);
  const {body:unrouted}=await author.fetch(endpoint+"/translate",{mode:"auto_missing",expected_revision:saved.page.draft_revision},"POST",200);
  assert.equal(unrouted.manual_fallback,true);
  assert(unrouted.eligible >= 1);
  // Use the actual reviewed glossary path, with zero provider calls.
  const {body: glossary}=await reviewer.fetch("/staff/admin/ai/glossary",{
    domain:"apparel_qc",term_key:"cms_handoff_nav",source_locale:"zh-CN",
    source_term:draft.nav_label_zh,target_locale:"en-US",target_term:"Verify warehouse workflow",
  },"POST",201);
  await glossaryReviewer.fetch(`/staff/admin/ai/glossary/${glossary.term.id}/approve`,{},"POST",200);
  await author.fetch(endpoint+"/translate",{mode:"auto_missing",expected_revision:saved.page.draft_revision},"POST",200);
  const {body:applied}=await author.fetch(endpoint+"/draft",{
    ...draft,expected_revision:saved.page.draft_revision,apply_approved_translations:true,
  },"PUT",200);
  assert.equal(applied.approved_translations_applied,1);
  assert.equal(applied.page.nav_label_en,"Verify warehouse workflow");
  const {body: publicAfter}=await visitor.fetch("/public/cms/page?path=/how-it-works&locale=en-US");
  assert.equal(publicAfter.page.nav_label,initialPublic.page.nav_label);
  assert.equal(publicAfter.page.version,initialPublic.page.version);
});

test("3. Bilingual translation integration (CMS_TEMPLATE_TRANSLATION_DRAFT), public media isolation/revocation, SEO & privacy-safe funnel", async () => {
  const admin = new Client();
  await admin.loginWithMfa("admin@qcw.test");
  const tplAdmin = new Client();
  await tplAdmin.loginWithMfa("inspector@qcw.test");
  const visitor = new Client();

  const { body: pagesRes } = await tplAdmin.fetch("/staff/admin/website/pages");
  const contactPage = pagesRes.pages.find((p: { slug: string }) => p.slug === "/contact");
  assert(contactPage);

  // Bilingual translation request uses CMS_TEMPLATE_TRANSLATION_DRAFT (fails closed to manual fallback when AI route is unconfigured)
  const { body: trErr } = await tplAdmin.fetch(
    `/staff/admin/website/pages/${contactPage.id}/translate`,
    {
      mode: "single_field",
      source_locale: "zh-CN",
      target_locale: "en-US",
      fields: [{ field_key: "seo_title", source_text: "联系我们 — QC Warehouse" }],
    },
    "POST",
    409,
  );
  assert.equal(trErr.error.code, "AI_ROUTE_NOT_CONFIGURED");
  assert(trErr.error.message.includes("CMS_TEMPLATE_TRANSLATION_DRAFT"), "Must route via CMS_TEMPLATE_TRANSLATION_DRAFT");

  // Public Media Isolation: reject private /api/, /evidence/, /orders/ paths with 422
  for (const badUrl of ["/api/v1/media/123", "/evidence/order-1/photo.jpg", "/private/secret.png", "../etc/passwd"]) {
    await tplAdmin.fetch(
      "/staff/admin/website/media",
      {
        asset_key: `bad_${randomUUID().slice(0, 8)}`,
        public_url: badUrl,
        alt_zh: "非法路径",
        alt_en: "Invalid private path",
      },
      "POST",
      422,
    );
  }

  // Create authorized_redacted and synthetic_demo assets
  const { body: redactedRes } = await tplAdmin.fetch(
    "/staff/admin/website/media",
    {
      asset_key: "wave29_redacted_sample",
      public_url: "/marketing/wave29-redacted.webp",
      alt_zh: "脱敏后实物验货样例图",
      alt_en: "Redacted inspection sample visual",
      usage_scope: "sample_report",
      license_status: "authorized_redacted",
      demonstration_badge: false,
      source_origin: "authorized_customer_release_2026",
    },
    "POST",
    201,
  );
  assert(redactedRes.asset.redaction_reviewed_by, "authorized_redacted must record redaction_reviewed_by");
  assert(redactedRes.asset.redaction_reviewed_at, "authorized_redacted must record redaction_reviewed_at");

  const { body: synthRes } = await tplAdmin.fetch(
    "/staff/admin/website/media",
    {
      asset_key: "wave29_synth_demo",
      public_url: "/marketing/wave29-synth.webp",
      alt_zh: "合成演示样例图",
      alt_en: "Synthetic demonstration visual",
      usage_scope: "marketing",
      license_status: "synthetic_demo",
      demonstration_badge: false,
      source_origin: "synthetic_studio",
    },
    "POST",
    201,
  );
  assert.equal(synthRes.asset.demonstration_badge, true, "synthetic_demo must force demonstration_badge=true");

  // Assign redacted asset as OG image on /contact, then revoke it -> unlinks OG & blocks re-publish referencing it
  const { body: contactDetail } = await tplAdmin.fetch(`/staff/admin/website/pages/${contactPage.id}`);
  await tplAdmin.fetch(
    `/staff/admin/website/pages/${contactPage.id}/draft`,
    {
      expected_revision: contactDetail.page.draft_revision,
      indexable: true,
      nav_group: contactDetail.page.nav_group,
      nav_order: contactDetail.page.nav_order,
      nav_label_zh: contactDetail.page.nav_label_zh,
      nav_label_en: contactDetail.page.nav_label_en,
      seo_title_zh: contactDetail.page.seo_title_zh,
      seo_title_en: contactDetail.page.seo_title_en,
      seo_description_zh: contactDetail.page.seo_description_zh,
      seo_description_en: contactDetail.page.seo_description_en,
      og_image_asset_id: redactedRes.asset.id,
      blocks: contactDetail.page.draft_blocks.map((b: Record<string, unknown>, idx: number) =>
        idx === 0 ? { ...b, media_asset_key: "wave29_redacted_sample" } : b,
      ),
    },
    "PUT",
    200,
  );

  // template_admin cannot revoke media (403); super_admin with MFA can
  await tplAdmin.fetch(`/staff/admin/website/media/${redactedRes.asset.id}/revoke`, { reason: "Unauthorized revoke" }, "POST", 403);
  const { body: revRes } = await admin.fetch(
    `/staff/admin/website/media/${redactedRes.asset.id}/revoke`,
    { reason: "Customer withdrew authorization" },
    "POST",
    200,
  );
  assert.equal(revRes.asset.license_status, "revoked");
  assert(revRes.impacted_pages.includes("/contact"));
  assert(revRes.downloaded_copies_note.includes("cannot be remotely deleted"));

  // Submitting /contact while draft still references revoked media key must fail with 409 MEDIA_REVOKED
  await tplAdmin.fetch(`/staff/admin/website/pages/${contactPage.id}/submit`, {}, "POST", 409);

  // SEO Audit & Structured Data: zero fake Review / AggregateRating, robots disallows /preview & private routes
  const { body: seoAudit } = await tplAdmin.fetch("/staff/admin/website/seo-audit");
  assert(seoAudit.total_pages >= 15);
  assert(seoAudit.sitemap_included_count >= 14);
  const contactSeo = seoAudit.items.find((i: { slug: string }) => i.slug === "/contact");
  assert(contactSeo.warnings.includes("revoked_media:wave29_redacted_sample"));

  // Revocation of an OG-only asset must invalidate an active review even
  // though the draft itself has no revoked content-block references.
  const pagePath = `/staff/admin/website/pages/${contactPage.id}`;
  const { body: ogReady } = await tplAdmin.fetch(pagePath);
  const { body: ogDraft } = await tplAdmin.fetch(
    `${pagePath}/draft`,
    {
      expected_revision: ogReady.page.draft_revision,
      expected_updated_at: ogReady.page.updated_at,
      indexable: ogReady.page.indexable,
      nav_group: ogReady.page.nav_group,
      nav_order: ogReady.page.nav_order,
      nav_label_zh: ogReady.page.nav_label_zh,
      nav_label_en: ogReady.page.nav_label_en,
      seo_title_zh: ogReady.page.seo_title_zh,
      seo_description_zh: ogReady.page.seo_description_zh,
      seo_description_en: ogReady.page.seo_description_en,
      blocks: contactDetail.page.draft_blocks,
      og_image_asset_id: synthRes.asset.id,
      seo_title_en: "OG-only unpublished draft",
    },
    "PUT",
    200,
  );
  const { body: ogSubmitted } = await tplAdmin.fetch(
    `${pagePath}/submit`,
    { expected_revision: ogDraft.page.draft_revision, expected_updated_at: ogDraft.page.updated_at },
    "POST",
  );
  const { body: ogInReview } = await admin.fetch(pagePath);
  assert.equal(ogSubmitted.page.status, "in_review");
  assert.equal(ogInReview.page.og_image_asset_id, synthRes.asset.id);
  await admin.fetch(
    `/staff/admin/website/media/${synthRes.asset.id}/revoke`,
    { reason: "Retire this synthetic OG-only asset" },
    "POST",
    200,
  );
  const { body: staleOgPublish } = await admin.fetch(
    `${pagePath}/publish`,
    { expected_revision: ogInReview.page.draft_revision, expected_updated_at: ogInReview.page.updated_at },
    "POST",
    409,
  );
  assert.equal(staleOgPublish.error.code, "CMS_PUBLISH_REQUIRES_REVIEW");
  const { body: unlinkedOg } = await admin.fetch(pagePath);
  assert.equal(unlinkedOg.page.og_image_asset_id, null);
  assert.equal(unlinkedOg.page.status, "draft");
  assert.equal(unlinkedOg.page.submitted_by, null);
  assert.equal(unlinkedOg.page.draft_revision, ogInReview.page.draft_revision + 1);
  assert(Date.parse(unlinkedOg.page.updated_at) > Date.parse(ogInReview.page.updated_at));
  assert.deepEqual(unlinkedOg.versions, ogInReview.versions, "Published snapshots must remain immutable");
  assert.equal(unlinkedOg.page.updated_by, ogInReview.page.updated_by, "Revoking permission is not authoring the draft");
  const { body: newOgReview } = await tplAdmin.fetch(
    `${pagePath}/submit`,
    { expected_revision: unlinkedOg.page.draft_revision, expected_updated_at: unlinkedOg.page.updated_at },
    "POST",
  );
  const { body: oldOgRevision } = await admin.fetch(
    `${pagePath}/publish`,
    { expected_revision: ogInReview.page.draft_revision, expected_updated_at: ogInReview.page.updated_at },
    "POST",
    409,
  );
  assert.equal(oldOgRevision.error.code, "VERSION_CONFLICT");
  const { body: freshOgRelease } = await admin.fetch(
    `${pagePath}/publish`,
    { expected_revision: newOgReview.page.draft_revision, expected_updated_at: newOgReview.page.updated_at },
    "POST",
  );
  assert.equal(freshOgRelease.published_version.snapshot.og_image_asset_id, null);

  const jsonLd = buildPublicStructuredData({
    origin: appOrigin,
    canonicalBasePath: "/pricing",
    locale: "en-US",
    pageTitle: "Pricing",
    pageDescription: "Transparent modular inspection pricing.",
  });
  const jsonLdStr = JSON.stringify(jsonLd);
  assert(jsonLdStr.includes("Organization") && jsonLdStr.includes("Service") && jsonLdStr.includes("BreadcrumbList"));
  assert(!jsonLdStr.includes("AggregateRating") && !jsonLdStr.includes('"Review"'), "Never fabricate Review/AggregateRating");

  const robotsConfig = robots();
  const rules = Array.isArray(robotsConfig.rules) ? robotsConfig.rules : [robotsConfig.rules];
  const disallowed = rules.flatMap((r) => (Array.isArray(r.disallow) ? r.disallow : r.disallow ? [r.disallow] : []));
  assert(disallowed.includes("/preview") && disallowed.includes("/admin") && disallowed.includes("/api/"));

  // Privacy-Safe Funnel: honest empty state before events, strict PII rejection (422), accurate conversion rates, rate limit 429
  const { body: emptyFunnel } = await tplAdmin.fetch("/staff/admin/website/funnel?days=30");
  assert.equal(emptyFunnel.has_data, false);
  assert.equal(emptyFunnel.privacy_mode, "server_side_anonymized_no_pii");
  assert.equal(emptyFunnel.third_party_scripts_loaded, false);
  assert.equal(emptyFunnel.conversion_rates.estimate_completion_rate, null);

  // Reject PII or query strings in funnel events
  await visitor.fetch("/public/funnel-events", { event_type: "page_view", route_path: "/pricing", email: "a@b.com" }, "POST", 422);
  await visitor.fetch("/public/funnel-events", { event_type: "page_view", route_path: "/pricing?token=secret" }, "POST", 422);

  // Record clean anonymized funnel events
  await visitor.fetch("/public/funnel-events", { event_type: "page_view", route_path: "/pricing", locale: "en-US", source_channel: "organic" }, "POST", 201);
  await visitor.fetch("/public/funnel-events", { event_type: "page_view", route_path: "/pricing", locale: "zh-CN", source_channel: "direct" }, "POST", 201);
  await visitor.fetch("/public/funnel-events", { event_type: "estimate_started", route_path: "/pricing", locale: "en-US", source_channel: "organic", service_code: "inspection" }, "POST", 201);
  await visitor.fetch("/public/funnel-events", { event_type: "estimate_succeeded", route_path: "/pricing", locale: "en-US", source_channel: "organic", service_code: "inspection" }, "POST", 201);
  await visitor.fetch("/public/funnel-events", { event_type: "cta_checkout_click", route_path: "/pricing", locale: "en-US", source_channel: "organic", service_code: "inspection" }, "POST", 201);
  await visitor.fetch("/public/funnel-events", { event_type: "inquiry_submitted", route_path: "/contact", locale: "zh-CN", source_channel: "direct" }, "POST", 201);

  const { body: liveFunnel } = await tplAdmin.fetch("/staff/admin/website/funnel?days=30");
  assert.equal(liveFunnel.has_data, true);
  assert.equal(liveFunnel.total_events, 6);
  assert.equal(liveFunnel.conversion_rates.estimate_completion_rate, 1);
  assert.equal(liveFunnel.conversion_rates.cta_after_estimate_rate, 1);
  assert.equal(liveFunnel.conversion_rates.inquiry_per_view_rate, 0.5);

  // Funnel rate limit (120/min -> 121st gets 429)
  resetFunnelRateLimiter();
  const flood = new Client();
  await flood.fetch("/public/inquiry-categories");
  for (let i = 0; i < 120; i++) {
    await flood.fetch("/public/funnel-events", { event_type: "page_view", route_path: "/", locale: "en-US" }, "POST", 201);
  }
  await flood.fetch("/public/funnel-events", { event_type: "page_view", route_path: "/", locale: "en-US" }, "POST", 429);
  resetFunnelRateLimiter();
});
