import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleContext } from "../app/locale-context";
import { OrderRefundDesk } from "../app/admin-orders";
import {
  OverdueDisposalDesk,
  StocktakeReviewAndIncidentPanel,
  StorageLocations,
  StorageMove,
} from "../app/storage-desk";
import { OperationsDesk } from "../app/operations-desk";
import { AdminUnifiedReceivablesPanel } from "../app/admin-receivables-billing";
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

const TEST_ACTOR = {
  id: "00000000-0000-0000-0000-000000000001",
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

const CASES: Array<{ name: string; build: () => ReactElement }> = [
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
];

for (const entry of CASES) {
  test(`SSR bilingual rendering: ${entry.name} renders cleanly in en-US and zh-CN`, () => {
    const enHtml = renderInLocale("en-US", entry.build());
    const zhHtml = renderInLocale("zh-CN", entry.build());
    const enText = visibleText(enHtml);
    const zhText = visibleText(zhHtml);

    assert.ok(enText.length > 20, `${entry.name}: en-US output unexpectedly short (${enText.length})`);
    assert.ok(!CJK_RE.test(enText), `${entry.name}: leaked Chinese characters in en-US mode -> ${enText}`);
    assert.ok(!STUB_RE.test(enText), `${entry.name}: stub text detected in en-US mode -> ${enText}`);
    assert.ok(CJK_RE.test(zhText), `${entry.name}: expected Chinese UI text in zh-CN mode`);
    assert.notEqual(enHtml, zhHtml, `${entry.name}: en-US and zh-CN HTML should differ`);
  });
}
