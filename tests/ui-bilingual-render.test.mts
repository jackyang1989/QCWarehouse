import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleContext } from "../app/locale-context";
import { stamp } from "../app/ui";
import { OrderRefundDesk } from "../app/admin-orders";
import {
  OverdueDisposalDesk,
  StocktakeReviewAndIncidentPanel,
  StorageLocations,
  StorageMove,
} from "../app/storage-desk";
import { OperationsDesk } from "../app/operations-desk";
import { AdminUnifiedReceivablesPanel } from "../app/admin-receivables-billing";
import { AdminPaymentsMerchantsHub } from "../app/admin-payments-hub";
import { AdminMediaCenterDesk } from "../app/admin-media";
import { AdminExceptionsProfitDesk } from "../app/admin-exceptions";
import { AdminShippingRatesDesk } from "../app/admin-shipping-rates";
import { AdminCustomersDirectory } from "../app/admin-customers";
import { AdminCaptureChannelsPanel } from "../app/admin-capture-channels";
import { AdminCostMarginPanel } from "../app/admin-cost-margin";
import { AdminCapacitySlaPanel } from "../app/admin-capacity-sla";
import { GlobalConfigInventoryDesk } from "../app/admin-config-inventory";
import { AdminStorageDesk } from "../app/admin-storage";
import { AdminLabelTemplatesDesk } from "../app/admin-label-templates";
import { AdminMeasurementTemplatesDesk } from "../app/admin-measurement-templates";
import { WarehouseCompareDesk, WarehousePutawayDesk } from "../app/warehouse-compare-putaway";
import { AdminReportTemplatesDesk } from "../app/admin-report-templates";
import { AdminKnowledgeDesk } from "../app/admin-knowledge";
import { AdminInstructionsDesk } from "../app/admin-instructions";
import { AdminOcrDesk } from "../app/admin-ocr";
import { WarehousePackingDesk } from "../app/warehouse-packing";
import { AdminAiDesk } from "../app/admin-ai";
import { AdminTranslationsDesk } from "../app/admin-translations";
import { AdminStoragePolicyDesk } from "../app/admin-storage-policy";
import { ScopeReview } from "../app/scope-review";
import { AdminWebsiteDesk } from "../app/admin-website";
import { AdminWhatsAppDesk } from "../app/admin-whatsapp-desk";
import { RegionAdministration } from "../app/admin-region-desk";
import { AdminGoldenDesk } from "../app/admin-golden-desk";
import { PublicShippingCalculator } from "../app/public-shipping-calculator";
import { CustomerCase } from "../app/ticket-desk";
import { InternalWorkspaceFooter, SiteFooter, WorkspaceNavigation } from "../app/chrome";
import { AdminPricingDesk } from "../app/admin-pricing";
import { AdminFinanceAnalytics, AdminRefundsWorkbench } from "../app/admin-finance";
import { WarehouseReceivingWorkbench } from "../app/warehouse-receiving";
import { StaffReport } from "../app/report-desk";
import { PublicManualQuotePage } from "../app/public-manual-quote";
import {
  AdminDisposalDetail,
  AdminDispositionReview,
  AdminDispositionsWorkbench,
  AdminIncidentDetail,
  AdminIncidentsWorkbench,
  AdminInspectionTaskDetail,
  AdminInspectionsWorkbench,
  AdminOverviewDashboard,
} from "../app/admin-operations";
import { NotFound } from "../app/not-found";

const req = createRequire(import.meta.url);
const cssProxy: Record<string, string> = new Proxy({} as Record<string, string>, {
  get: (_target, prop) => (typeof prop === "symbol" || prop === "__esModule" || prop === "then" ? undefined : prop === "default" ? (cssProxy as unknown as string) : String(prop)),
});
(req as any).extensions[".css"] = (mod: { exports: unknown }) => {
  mod.exports = cssProxy;
};
const { AdminDesk, LogisticsConfiguration, TaskView, WarehouseDispatchBatch, WarehouseItemView, WarehousePackageView, WarehouseScan } = await import("../app/staff");
const { WarehouseShiftHandover } = await import("../app/warehouse-shift-handover");
const { WarehouseMobileDesk } = await import("../app/warehouse-mobile");
const { AdminPrivacyDesk } = await import("../app/admin-privacy-desk");

const TEST_ACTOR = {
  id: "00000000-0000-0000-0000-000000000001",
  kind: "staff",
  email: "admin@test.local",
  display_name: "Test Admin",
  role: "super_admin",
  roles: ["super_admin", "warehouse_admin", "finance", "support", "reviewer", "receiver", "inspector"],
  status: "active",
  session_id: "00000000-0000-0000-0000-000000000002",
  mfa_verified: true,
} as any;

const CJK_RE = /[\u4e00-\u9fff]/;
const STUB_RE = /\b(TODO|TBD|FIXME|Lorem ipsum)\b|\?\?\?/;

function renderInLocale(locale: "en-US" | "zh-CN", element: ReactElement): string {
  return renderToStaticMarkup(
    createElement(
      LocaleContext.Provider,
      { value: { locale, saving: false, switchLocale: async () => {} } },
      element,
    ),
  );
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const CASES: Array<{ name: string; build: (locale: "en-US" | "zh-CN") => ReactElement }> = [
  { name: "OrderRefundDesk (admin-orders)", build: () => createElement(OrderRefundDesk, { number: "QW-2026-0001" }) },
  { name: "StorageLocations (storage-desk)", build: () => createElement(StorageLocations, { warehouseLinks: [] }) },
  { name: "OverdueDisposalDesk (storage-desk)", build: () => createElement(OverdueDisposalDesk) },
  { name: "StocktakeReviewAndIncidentPanel (storage-desk)", build: () => createElement(StocktakeReviewAndIncidentPanel) },
  { name: "StorageMove (storage-desk)", build: () => createElement(StorageMove, { actor: TEST_ACTOR }) },
  { name: "OperationsDesk (operations-desk)", build: () => createElement(OperationsDesk) },
  { name: "AdminUnifiedReceivablesPanel (admin-receivables-billing)", build: () => createElement(AdminUnifiedReceivablesPanel) },
  { name: "AdminMediaCenterDesk (admin-media)", build: () => createElement(AdminMediaCenterDesk, { actor: TEST_ACTOR }) },
  { name: "AdminExceptionsProfitDesk (admin-exceptions)", build: () => createElement(AdminExceptionsProfitDesk, { actor: TEST_ACTOR }) },
  { name: "AdminShippingRatesDesk (admin-shipping-rates)", build: () => createElement(AdminShippingRatesDesk, { actor: TEST_ACTOR }) },
  { name: "AdminCustomersDirectory (admin-customers)", build: () => createElement(AdminCustomersDirectory, { actor: TEST_ACTOR }) },
  { name: "AdminCaptureChannelsPanel (admin-capture-channels)", build: () => createElement(AdminCaptureChannelsPanel) },
  { name: "AdminCostMarginPanel (admin-cost-margin)", build: () => createElement(AdminCostMarginPanel, { actor: TEST_ACTOR }) },
  { name: "AdminCapacitySlaPanel (admin-capacity-sla)", build: () => createElement(AdminCapacitySlaPanel, { actor: TEST_ACTOR }) },
  { name: "GlobalConfigInventoryDesk (admin-config-inventory)", build: () => createElement(GlobalConfigInventoryDesk) },
  { name: "AdminStorageDesk (admin-storage)", build: () => createElement(AdminStorageDesk, { actor: TEST_ACTOR }) },
  { name: "AdminLabelTemplatesDesk (admin-label-templates)", build: () => createElement(AdminLabelTemplatesDesk, { actor: TEST_ACTOR }) },
  { name: "AdminMeasurementTemplatesDesk (admin-measurement-templates)", build: () => createElement(AdminMeasurementTemplatesDesk, { actor: TEST_ACTOR }) },
  { name: "WarehouseCompareDesk (warehouse-compare-putaway)", build: () => createElement(WarehouseCompareDesk, { actor: TEST_ACTOR }) },
  { name: "WarehousePutawayDesk (warehouse-compare-putaway)", build: () => createElement(WarehousePutawayDesk) },
  { name: "AdminReportTemplatesDesk (admin-report-templates)", build: () => createElement(AdminReportTemplatesDesk, { actor: TEST_ACTOR }) },
  { name: "AdminKnowledgeDesk (admin-knowledge)", build: () => createElement(AdminKnowledgeDesk, { actor: TEST_ACTOR }) },
  { name: "AdminInstructionsDesk (admin-instructions)", build: () => createElement(AdminInstructionsDesk, { actor: TEST_ACTOR }) },
  { name: "AdminOcrDesk (admin-ocr)", build: () => createElement(AdminOcrDesk, { actor: TEST_ACTOR }) },
  { name: "WarehousePackingDesk (warehouse-packing)", build: () => createElement(WarehousePackingDesk, { actor: TEST_ACTOR }) },
  { name: "AdminAiDesk (admin-ai)", build: () => createElement(AdminAiDesk, { actor: TEST_ACTOR }) },
  { name: "AdminTranslationsDesk (admin-translations)", build: () => createElement(AdminTranslationsDesk, { actor: TEST_ACTOR }) },
  { name: "AdminStoragePolicyDesk (admin-storage-policy)", build: () => createElement(AdminStoragePolicyDesk, { actor: TEST_ACTOR }) },
  { name: "ScopeReview (customer mode)", build: () => createElement(ScopeReview, { orderId: "00000000-0000-0000-0000-000000000001", staff: false, onSave: () => {} }) },
  { name: "ScopeReview (staff mode)", build: () => createElement(ScopeReview, { orderId: "00000000-0000-0000-0000-000000000001", staff: true, onSave: () => {} }) },
  { name: "AdminWebsiteDesk (admin-website)", build: () => createElement(AdminWebsiteDesk, { actor: TEST_ACTOR }) },
  { name: "AdminWhatsAppDesk (admin-whatsapp-desk)", build: () => createElement(AdminWhatsAppDesk, { demo: false }) },
  { name: "RegionAdministration (admin-region-desk)", build: () => createElement(RegionAdministration, { actor: TEST_ACTOR }) },
  { name: "AdminGoldenDesk (admin-golden-desk)", build: () => createElement(AdminGoldenDesk, { actor: TEST_ACTOR }) },
  { name: "PublicShippingCalculator (public-shipping-calculator)", build: () => createElement(PublicShippingCalculator) },
  { name: "CustomerCase (ticket-desk)", build: () => createElement(CustomerCase, { id: "00000000-0000-0000-0000-000000000001" }) },
  { name: "SiteFooter (chrome)", build: () => createElement(SiteFooter) },
  { name: "InternalWorkspaceFooter (chrome)", build: () => createElement(InternalWorkspaceFooter, { area: "admin" }) },
  { name: "WorkspaceNavigation (chrome)", build: () => createElement(WorkspaceNavigation, { area: "warehouse", title: "Warehouse", links: [["/wh/execute", "Execute"]], path: "/wh/execute" }) },
  { name: "AdminPricingDesk (admin-pricing)", build: () => createElement(AdminPricingDesk, { actor: TEST_ACTOR }) },
  { name: "AdminRefundsWorkbench (admin-finance)", build: () => createElement(AdminRefundsWorkbench) },
  { name: "AdminFinanceAnalytics (admin-finance)", build: () => createElement(AdminFinanceAnalytics, { demo: false, actor: TEST_ACTOR }) },
  { name: "WarehouseReceivingWorkbench (warehouse-receiving)", build: () => createElement(WarehouseReceivingWorkbench, { actor: TEST_ACTOR }) },
  { name: "StaffReport (report-desk)", build: () => createElement(StaffReport, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "PublicManualQuotePage (public-manual-quote)", build: (locale) => createElement(PublicManualQuotePage, { token: "test-token", locale }) },
  {
    name: "AdminOverviewDashboard (admin-operations)",
    build: () =>
      createElement(AdminOverviewDashboard, {
        deskData: {
          effectiveLaunchMode: "staging_only",
          overviewMetrics: {
            production_orders: 2,
            test_orders: 1,
            pending_refunds: 1,
            pending_manual_quotes: 1,
            pending_report_reviews: 1,
            delivered_unreceived: 0,
            unmatched_packages: 0,
            open_tickets: 1,
            open_disputes: 0,
            exception_orders: 0,
            sla_overdue: 0,
            open_incidents: 0,
            submitted_stocktakes: 0,
            failed_jobs: 0,
            awaiting_samples: 1,
            queued_or_inspecting: 1,
            qa_review: 0,
            dispatch_pending: 1,
            active_customers: 2,
          },
          dailyTrend: [{ day: "2026-12-14", total: 2, completed: 1 }],
        },
        error: "",
        reload: () => {},
        actor: TEST_ACTOR,
      }),
  },
  { name: "AdminInspectionsWorkbench (admin-operations)", build: () => createElement(AdminInspectionsWorkbench, { actor: TEST_ACTOR }) },
  { name: "AdminInspectionTaskDetail (admin-operations)", build: () => createElement(AdminInspectionTaskDetail, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "AdminDispositionsWorkbench (admin-operations)", build: () => createElement(AdminDispositionsWorkbench, { reloadDesk: () => {}, actor: TEST_ACTOR }) },
  { name: "AdminDispositionReview (admin-operations)", build: () => createElement(AdminDispositionReview, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "AdminDisposalDetail (admin-operations)", build: () => createElement(AdminDisposalDetail, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "AdminIncidentsWorkbench (admin-operations)", build: () => createElement(AdminIncidentsWorkbench, { actor: TEST_ACTOR }) },
  { name: "AdminIncidentDetail (admin-operations)", build: () => createElement(AdminIncidentDetail, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "NotFound (not-found)", build: () => createElement(NotFound) },
  { name: "WarehouseDispatchBatch (staff)", build: () => createElement(WarehouseDispatchBatch, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "TaskView (staff)", build: () => createElement(TaskView, { id: "00000000-0000-0000-0000-000000000001", actor: TEST_ACTOR }) },
  { name: "LogisticsConfiguration (staff)", build: () => createElement(LogisticsConfiguration) },
  { name: "AdminDesk (staff)", build: () => createElement(AdminDesk, { actor: TEST_ACTOR, path: "/admin/config" }) },
  { name: "WarehouseScan (staff)", build: () => createElement(WarehouseScan, { actor: TEST_ACTOR }) },
  { name: "WarehousePackageView (staff)", build: () => createElement(WarehousePackageView, { code: "P000001", actor: TEST_ACTOR }) },
  { name: "WarehouseItemView (staff)", build: () => createElement(WarehouseItemView, { code: "S000001", actor: TEST_ACTOR }) },
  { name: "AdminPaymentsMerchantsHub (admin-payments-hub)", build: () => createElement(AdminPaymentsMerchantsHub, { actor: TEST_ACTOR }) },
  { name: "WarehouseShiftHandover (warehouse-shift-handover)", build: () => createElement(WarehouseShiftHandover) },
  { name: "WarehouseMobileDesk (warehouse-mobile)", build: () => createElement(WarehouseMobileDesk, { actor: TEST_ACTOR }) },
  { name: "AdminPrivacyDesk (admin-privacy-desk)", build: () => createElement(AdminPrivacyDesk, { actor: TEST_ACTOR }) },
];

for (const entry of CASES) {
  test(`SSR bilingual rendering: ${entry.name} renders cleanly in en-US and zh-CN`, () => {
    const enHtml = renderInLocale("en-US", entry.build("en-US"));
    const zhHtml = renderInLocale("zh-CN", entry.build("zh-CN"));
    const enText = visibleText(enHtml);
    const zhText = visibleText(zhHtml);

    assert.ok(enText.length > 20, `${entry.name}: en-US output unexpectedly short (${enText.length})`);
    assert.ok(!CJK_RE.test(enText), `${entry.name}: leaked Chinese characters in en-US mode -> ${enText}`);
    assert.ok(!STUB_RE.test(enText), `${entry.name}: stub text detected in en-US mode -> ${enText}`);
    assert.ok(CJK_RE.test(zhText), `${entry.name}: expected Chinese UI text in zh-CN mode`);
    assert.notEqual(enHtml, zhHtml, `${entry.name}: en-US and zh-CN HTML should differ`);
  });
}

test("stamp() handles valid locales and gracefully ignores locale/invalid timeZone values", () => {
  const sampleTs = "2026-12-14T10:50:00Z";
  const zhOut = stamp(sampleTs, true, "zh-CN");
  const enOut = stamp(sampleTs, false, "en-US");
  const fallbackOut = stamp(sampleTs, false, "Invalid/Zone");

  assert.ok(zhOut && zhOut !== "—", `Expected formatted zh timestamp, got: ${zhOut}`);
  assert.ok(enOut && enOut !== "—", `Expected formatted en timestamp, got: ${enOut}`);
  assert.ok(fallbackOut && fallbackOut !== "—", `Expected formatted fallback timestamp, got: ${fallbackOut}`);
});
