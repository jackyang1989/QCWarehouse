"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CustomerActions, CustomerDesk, DemoCheckout, OrderFulfillment, OrderView, ReportView, TrackView } from "./customer";
import { CustomerOrderExceptionDetail } from "./customer-order-exception";
import { CustomerInspectionCart } from "./customer-cart";
import { CustomerManualQuotesDesk } from "./customer-manual-quotes";
import { CustomerProductHistory } from "./customer-product-history";
import { CustomerAddressBookPage } from "./customer-addresses";
import { CustomerShipmentsDesk } from "./customer-shipments";
import { CustomerGoldenSamplesDesk } from "./customer-golden-samples";
import { AdminDesk, LogisticsConfiguration, LogisticsDesk, WarehouseDesk, WarehouseDispatchBatch, WarehouseItemView, WarehousePackageView, WarehouseScan } from "./staff";
import { OrderInspectionRouter, ThreeColumnInspectionWorkbench } from "./warehouse-inspection-workbench";
import { WarehouseCompareDesk, WarehousePutawayDesk } from "./warehouse-compare-putaway";
import { WarehouseIdentifyWorkbench, WarehouseReceivingWorkbench } from "./warehouse-receiving";
import { WarehouseMobileDesk } from "./warehouse-mobile";
import { MobileCapturePairing } from "./mobile-capture-pairing";
import { WarehousePackingDesk } from "./warehouse-packing";
import { WarehouseShiftHandover } from "./warehouse-shift-handover";
import { WarehouseDispatchDesk } from "./warehouse-dispatch-desk";
import { AdminCustomerDetail, AdminCustomersDirectory } from "./admin-customers";
import { AdminPaymentDetail, AdminRefundDetail } from "./admin-finance";
import { AdminIntegrationsDesk } from "./admin-integrations";
import { AdminKnowledgeDesk } from "./admin-knowledge";
import { AdminMeasurementTemplatesDesk } from "./admin-measurement-templates";
import { AdminReportTemplatesDesk } from "./admin-report-templates";
import { AdminPricingDesk } from "./admin-pricing";
import { AdminShippingRatesDesk } from "./admin-shipping-rates";
import { AdminStoragePolicyDesk } from "./admin-storage-policy";
import { PublicShippingCalculator } from "./public-shipping-calculator";
import { AdminTranslationsDesk } from "./admin-translations";
import { AdminWebsiteDesk } from "./admin-website";
import { AdminInquiriesDesk } from "./admin-inquiries";
import { AdminInstructionsDesk } from "./admin-instructions";
import { AdminLabelTemplatesDesk } from "./admin-label-templates";
import { AdminReconciliationDesk } from "./admin-reconciliation";
import { AdminBackupsDesk } from "./admin-backups";
import { AdminMonitoringDesk } from "./admin-monitoring";
import { AdminDispatchVerificationDesk } from "./admin-dispatch";
import { AdminExceptionsProfitDesk } from "./admin-exceptions";
import { ROLE_ZH } from "./admin-labels";
import { AdminDispositionReview, AdminDisposalDetail, AdminIncidentDetail, AdminInspectionsWorkbench, AdminInspectionTaskDetail } from "./admin-operations";
import { AdminMediaCenterDesk, AdminMediaDetailDesk } from "./admin-media";
import { AdminOrderDetailWorkbench } from "./admin-orders";
import { Tag, useLoad, WorkspaceTimeZone } from "./ui";
import { StaffPassword } from "./staff-password";
import { Brand, InternalWorkspaceFooter, PublicFooter, PublicHeader, QuickSwitch, SignOut, SiteFooter, StaffGlobalOmnibox, switchDemoPortal, WorkspaceNavigation, workspacePosition } from "./chrome";
import { useMobileNavigation } from "./mobile-navigation";
import { FAQ } from "./faq";
import { PublicContactWidget } from "./public-contact-widget";
import { PublicInquiry } from "./public-inquiry";
import { PublicManualQuotePage } from "./public-manual-quote";
import { PublicCatalogRouter, PublicHowItWorks, PublicLegal } from "./public-site";
import { ReportGuide } from "./report-guide";
import { StorageLocations, StorageMove } from "./storage-desk";
import { CustomerCase, StaffTicket, StaffTicketQueue } from "./ticket-desk";
import { ReportDesk, ReportQaTarget, StaffReport } from "./report-desk";
import { OperationsDesk } from "./operations-desk";
import { PublishedReports } from "./report-sharing";
import { AuditDesk } from "./audit-desk";
import { NotificationInbox, StaffNotificationInbox, WorkspaceNotificationBell } from "./notifications";
import { LocaleProvider, useLocale, WorkspaceLanguageSwitcher } from "./i18n-client";
import { t } from "../packages/core/i18n/messages";
import { BRAND_NAME } from "../packages/core/brand";
import { localizePublicPath, type EnabledLocale } from "../packages/core/locale-contract";

import { canOpenStaffPage, customerDestination, customerTabs, staffHome, staffTabs, withDestination, type PortalRoute } from "../packages/core/portal-routes";

import type { Actor } from "../packages/core/common";

const CUSTOMER_TAB_KEYS: Record<string, string> = {
  "/account": "tab.customer.account",
  "/orders": "tab.customer.orders",
  "/orders/new": "tab.customer.newOrder",
  "/cart": "tab.customer.cart",
  "/product-history": "tab.customer.productHistory",
  "/addresses": "tab.customer.addresses",
  "/shipments": "tab.customer.shipments",
  "/golden-samples": "tab.customer.goldenSamples",
  "/parcels": "tab.customer.parcels",
  "/items": "tab.customer.items",
  "/reports": "tab.customer.reports",
  "/account/billing": "tab.customer.billing",
  "/support": "tab.customer.support",
  "/actions": "tab.customer.actions",
  "/account/notifications": "tab.customer.notifications",
};

const STAFF_ROLE_EN: Record<string, string> = {
  super_admin:"Super administrator", finance:"Finance", support:"Support and operations",
  template_admin:"Templates and catalog", warehouse_admin:"Warehouse administrator",
  receiver:"Receiving and inventory", inspector:"Inspector", reviewer:"Independent QA reviewer",
};

type PortalProps = {
  path:string;
  target:string;
  route:PortalRoute;
  actor:Actor|null;
  demo?:boolean;
  timeZone?:string;
  customerAccount?:string;
  initialLocale?:EnabledLocale;
};

export function Portal(props: PortalProps) {
  const isStaffDefault = props.route.area === "warehouse" || props.route.area === "admin";
  const resolvedInitialLocale: EnabledLocale = props.initialLocale
    ?? (props.path === "/zh" || props.path.startsWith("/zh/") ? "zh-CN" : isStaffDefault ? "zh-CN" : "en-US");
  return (
    <LocaleProvider initialLocale={resolvedInitialLocale} authenticated={Boolean(props.actor)}>
      <PortalInner {...props}/>
    </LocaleProvider>
  );
}

function PortalInner({path,target,route,actor:a,demo=false,timeZone,customerAccount}:PortalProps) {
  const { locale } = useLocale();
  useEffect(() => {
    if (route.view === "warehouse-identify") {
      document.title = t(locale, "h16.title") + " · " + t(locale, "workspace.warehouseTitle") + " | " + BRAND_NAME;
    }
  }, [route.view, locale]);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const menuToggle=useRef<HTMLButtonElement>(null);
  const mobileNavigation=useRef<HTMLElement>(null);
  useEffect(() => {
    try {
      if (window.localStorage.getItem("qcw_sidebar_collapsed") === "1") {
        setSidebarCollapsed(true);
      }
    } catch {
      // ignore storage failure
    }
  }, []);
  function toggleSidebarCollapsed() {
    setSidebarCollapsed(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem("qcw_sidebar_collapsed", next ? "1" : "0");
      } catch {
        // ignore storage failure
      }
      return next;
    });
  }
  const closeMobileNavigation=useCallback(() => setMobileNavOpen(false), []);
  useEffect(() => { setMobileNavOpen(false); }, [path]);
  useMobileNavigation(mobileNavOpen, "(max-width: 1023px)", mobileNavigation, menuToggle, closeMobileNavigation);
  const isStaff=route.area==="warehouse"||route.area==="admin";
  const publicPage=route.area==="public";
  const canonicalPublicPath=publicPage&&(path==="/zh"||path.startsWith("/zh/"))?(path.slice(3)||"/"):path;
  const staffPermsLoad=useLoad(isStaff&&a?.kind==="staff"?"/staff/me/effective-permissions":null);
  const effectivePermissions=staffPermsLoad.data?.permissions as string[]|undefined;
  const warehouseLinks=a?.kind==="staff"?staffTabs("warehouse",a.roles,effectivePermissions,locale):[];
  const adminLinks=a?.kind==="staff"?staffTabs("admin",a.roles,effectivePermissions,locale):[];
  const localizedCustomerTabs:[string,string][]=customerTabs.map(([href,label])=>[
    href,
    CUSTOMER_TAB_KEYS[href]?t(locale,CUSTOMER_TAB_KEYS[href]):label,
  ]);
  const links=route.area==="warehouse"?warehouseLinks:route.area==="admin"?adminLinks:a?.kind==="customer"?localizedCustomerTabs:[];
  const staffRoleLabel = (role: string) => (locale === "zh-CN" ? ROLE_ZH : STAFF_ROLE_EN)[role] ?? role;
  const needsPermissionCheck=isStaff&&a?.kind==="staff"&&!canOpenStaffPage(path,route,a.roles)&&
    (path==="/admin/integrations/ocr"||route.view==="warehouse-mobile"||route.view==="warehouse-camera");
  let content;
  if(route.view==="catalog") content=<PublicCatalogRouter path={canonicalPublicPath}/>;
  else if(route.view==="public-shipping-calculator") content=<PublicShippingCalculator/>;
  else if(route.view==="how-it-works") content=<PublicHowItWorks/>;
  else if(route.view==="faq") content=<FAQ/>;
  else if(route.view==="public-inquiry") content=<PublicInquiry actorKind={a?.kind}/>;
  else if(route.view==="public-manual-quote") content=<PublicManualQuotePage token={route.id} locale={locale}/>;
  else if(route.view==="report-guide") content=<ReportGuide/>;
  else if(route.view==="legal") content=<PublicLegal path={canonicalPublicPath}/>;
  else if(!a) content=null;
  else if(needsPermissionCheck&&!staffPermsLoad.data&&!staffPermsLoad.denied) content=staffPermsLoad.refreshing
    ? <section className="panel" role="status">{t(locale,"workspace.checkAccess")}</section>
    : <section className="panel">
        <p role="alert">{t(locale,"workspace.checkAccessFailed")}</p>
        <button type="button" className="button" onClick={staffPermsLoad.reload}>{t(locale,"workspace.retry")}</button>
      </section>;
  else if(isStaff && a.kind!=="staff") content=<section className="panel narrow"><h1>{t(locale,"workspace.staffAccessRequired")}</h1>
    <p>{t(locale,"workspace.staffAccessAccount",{workspace:t(locale,route.area==="warehouse"?"workspace.warehouseTitle":"workspace.adminTitle")})}</p>
    <div className="actions">
      <Link className="button primary" href={withDestination("/staff/login",target)}>{t(locale,"workspace.staffSignIn")}</Link>
      <Link className="button" href="/orders">{t(locale,"workspace.returnCustomer")}</Link>
    </div></section>;
  else if(isStaff&&!canOpenStaffPage(path,route,a.roles,effectivePermissions)) content=<section className="panel"><h1>{t(locale,"workspace.staffPermissionDenied")}</h1>
    <p>{t(locale,"workspace.assignedRoles",{roles:a.roles.map(staffRoleLabel).join(locale==="zh-CN"?"、":", ")||t(locale,"workspace.noRoles")})}</p>
    <p className="muted">{t(locale,"workspace.staffPermissionAdvice")}</p>
    <div className="actions">
      {staffHome(a.roles)&&<Link className="button primary" href={staffHome(a.roles)!}>{t(locale,"workspace.returnStaff")}</Link>}
      {demo&&<button type="button" className="button" onClick={()=>void switchDemoPortal(target,"admin@qcw.test")}>
        {t(locale,"workspace.demoSwitchAdmin")}
      </button>}
    </div></section>;
  else if(route.view==="logistics"||route.view==="admin-tracking-detail") content=<LogisticsDesk key={path} actor={a} trackerId={route.view==="admin-tracking-detail"?route.id.toLowerCase():undefined}/>;
  else if(route.view==="logistics-configuration") content=<LogisticsConfiguration/>;
  else if(route.view==="admin-integrations") content=<AdminIntegrationsDesk path={path} actor={a} demo={demo}/>;
  else if(route.view==="admin-translations") content=<AdminTranslationsDesk actor={a}/>;
  else if(route.view==="admin-knowledge") content=<AdminKnowledgeDesk actor={a}/>;
  else if(route.view==="admin-measurement-templates") content=<AdminMeasurementTemplatesDesk actor={a}/>;
  else if(route.view==="admin-report-templates") content=<AdminReportTemplatesDesk actor={a}/>;
  else if(route.view==="admin-pricing") content=<AdminPricingDesk actor={a}/>;
  else if(route.view==="admin-shipping-rates") content=<AdminShippingRatesDesk actor={a}/>;
  else if(route.view==="admin-storage-policy") content=<AdminStoragePolicyDesk actor={a}/>;
  else if(route.view==="admin-website") content=<AdminWebsiteDesk actor={a}/>;
  else if(route.view==="admin-inquiries") content=<AdminInquiriesDesk actor={a}/>;
  else if(route.view==="admin-instructions") content=<AdminInstructionsDesk actor={a}/>;
  else if(route.view==="admin-label-templates") content=<AdminLabelTemplatesDesk actor={a}/>;
  else if(route.view==="admin-reconciliation") content=<AdminReconciliationDesk actor={a}/>;
  else if(route.view==="admin-backups") content=<AdminBackupsDesk/>;
  else if(route.view==="admin-monitoring") content=<AdminMonitoringDesk/>;
  else if(route.view==="admin-dispatch") content=<AdminDispatchVerificationDesk actor={a}/>;
  else if(route.view==="admin-exceptions") content=<AdminExceptionsProfitDesk actor={a}/>;
  else if(route.view==="staff-notifications") content=<StaffNotificationInbox actor={a} area={route.area as "warehouse"|"admin"}/>;
  else if(route.view==="warehouse-scan") content=<WarehouseScan actor={a}/>;
  else if(route.view==="warehouse-camera") content=<MobileCapturePairing actorId={a.id}/>;
  else if(route.view==="warehouse-mobile") content=<WarehouseMobileDesk actor={a}/>;
  else if(route.view==="warehouse-receiving") content=<WarehouseReceivingWorkbench actor={a}/>;
  else if(route.view==="warehouse-identify") content=<WarehouseIdentifyWorkbench actor={a}/>;
  else if(route.view==="warehouse-item") content=<WarehouseItemView code={route.id} actor={a}/>;
  else if(route.view==="warehouse-package") content=<WarehousePackageView code={route.id} actor={a}/>;
  else if(route.view==="dispatch-batch") content=<WarehouseDispatchBatch key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="report-desk") content=<ReportDesk actor={a}/>;
  else if(route.view==="report-qa-target") content=<ReportQaTarget key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="staff-report") content=<StaffReport key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="operations") content=<OperationsDesk/>;
  else if(path==="/admin/audit") content=<AuditDesk/>;
  else if(route.view==="storage-move") content=<StorageMove path={path} actor={a}/>;
  else if(route.view==="storage-locations") content=<StorageLocations warehouseLinks={warehouseLinks}/>;
  else if(route.view==="admin"||route.view==="admin-inspection-template") content=<AdminDesk key={path} path={path} actor={a} demo={demo}/>;
  else if(route.view==="admin-customers") content=<AdminCustomersDirectory actor={a}/>;
  else if(route.view==="admin-customer") content=<AdminCustomerDetail key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="admin-payment") content=<AdminPaymentDetail key={route.id} id={route.id} demo={demo}/>;
  else if(route.view==="admin-refund") content=<AdminRefundDetail key={route.id} id={route.id} demo={demo} actor={a}/>;
  else if(route.view==="admin-inspections") content=<AdminInspectionsWorkbench actor={a}/>;
  else if(route.view==="admin-inspection-task") content=<AdminInspectionTaskDetail key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="admin-media") content=<AdminMediaCenterDesk actor={a}/>;
  else if(route.view==="admin-media-detail") content=<AdminMediaDetailDesk key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="admin-incident") content=<AdminIncidentDetail key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="admin-disposition-review") content=<AdminDispositionReview key={route.id} id={route.id.toLowerCase()} actor={a}/>;
  else if(route.view==="admin-disposal") content=<AdminDisposalDetail key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="staff-tickets") content=<StaffTicketQueue actor={a}/>;
  else if(route.view==="staff-ticket") content=<StaffTicket key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="staff-order") content=<AdminOrderDetailWorkbench key={route.id} number={route.id} actor={a}/>;
  else if(route.view==="order-inspect") content=<OrderInspectionRouter key={route.id} orderRef={route.id} actor={a}/>;
  else if(route.view==="warehouse-compare") content=<WarehouseCompareDesk actor={a}/>;
  else if(route.view==="warehouse-compare-task") content=<WarehouseCompareDesk key={route.id} taskId={route.id} actor={a}/>;
  else if(route.view==="warehouse-putaway") content=<WarehousePutawayDesk/>;
  else if(route.view==="warehouse-packing") content=<WarehousePackingDesk actor={a}/>;
  else if(route.view==="warehouse-shift-handover") content=<WarehouseShiftHandover/>;
  else if(route.view==="warehouse-dispatch-desk") content=<WarehouseDispatchDesk/>;
  else if(route.view==="task") content=<ThreeColumnInspectionWorkbench key={route.id} id={route.id} actor={a}/>;
  else if(route.view==="warehouse") content=<WarehouseDesk path={path} actor={a} demo={demo}/>;
  else if(a.kind!=="customer") content=<section className="panel narrow"><h1>{t(locale,"workspace.customerAccessRequired")}</h1>
    <p>{t(locale,"workspace.customerAccessAccount")}</p>
    <div className="actions">
      {demo&&<button type="button" className="button primary" onClick={()=>void switchDemoPortal(customerDestination(target)??"/orders","customer@qcw.test")}>
        {t(locale,"workspace.demoSwitchCustomer")}
      </button>}
      <Link className={demo?"button":"button primary"} href={withDestination("/login",customerDestination(target))}>{t(locale,"workspace.customerSignIn")}</Link>
    </div></section>;
  else if(route.view==="customer-cart") content=<CustomerInspectionCart key={a.id+target} customerId={a.id}/>;
  else if(route.view==="customer-manual-quotes") content=<CustomerManualQuotesDesk key={a.id+target}/>;
  else if(route.view==="product-history") content=<CustomerProductHistory key={a.id}/>;
  else if(route.view==="customer-addresses") content=<CustomerAddressBookPage key={a.id} customerId={a.id}/>;
  else if(route.view==="customer-shipments") content=<CustomerShipmentsDesk key={a.id}/>;
  else if(route.view==="customer-golden-samples") content=<CustomerGoldenSamplesDesk key={a.id}/>;
  else if(route.view==="new-order") content=<CustomerInspectionCart key={a.id+target} customerId={a.id}/>;
  else if(route.view==="customer-actions") content=<CustomerActions/>;
  else if(route.view==="customer-case") content=<CustomerCase key={route.recordId??route.id} id={route.recordId??route.id} order={route.recordId?route.id:undefined}/>;
  else if(route.view==="order-exception"&&route.recordId) content=<CustomerOrderExceptionDetail key={route.recordId} orderRef={route.id} exceptionId={route.recordId}/>;
  else if((route.view==="order-quote"||route.view==="order-shipment")&&route.recordId) content=<OrderFulfillment key={route.recordId} order={route.id} id={route.recordId} kind={route.view==="order-quote"?"quotes":"shipments"}/>;
  else if(route.view==="report") content=<ReportView key={route.id} number={route.id} version={route.version}/>;
  else if(path==="/reports") content=<PublishedReports key={a.id+":"+a.org}/>;
  else if(path==="/account/notifications"||path==="/notifications") content=<NotificationInbox/>;
  else if(route.view==="order") content=<OrderView key={a.id+":"+a.org+":"+route.id} number={route.id} section={route.section} demo={demo}/>;
  else if(route.view==="demo") content=<DemoCheckout id={route.id}/>;
  else if(route.view==="parcel") content=<TrackView kind="parcels" id={route.id}/>;
  else if(route.view==="shipment") content=<OrderFulfillment key={route.id} id={route.id} kind="shipments"/>;
  else content=<CustomerDesk key={path==="/support"?a.id+":"+a.org:undefined} path={path==="/billing"?"/account/billing":path} demo={demo}/>;
  const homeLink=a?.kind==="customer"?"/account":undefined;
  if(publicPage||!a||links.length===0) {
    const showContactWidget = publicPage && !["login", "staff-login", "onboarding", "account-recovery"].includes(route.view);
    return <>
      <PublicHeader path={path} accountHref={homeLink} staff={a?.kind==="staff"} actor={a} demo={demo} locale={locale}/>
      <main className={`public-shell view-${route.view}`} id="main-content" lang={locale} tabIndex={-1}>{content}</main>
      {publicPage ? <PublicFooter locale={locale} path={canonicalPublicPath} authenticated={Boolean(a)}/> : <SiteFooter locale={locale}/>}
      {showContactWidget && <PublicContactWidget locale={locale} actor={a}/>}
    </>;
  }

  const section=route.area==="admin"?t(locale,"workspace.adminTitle"):route.area==="warehouse"?t(locale,"workspace.warehouseTitle"):t(locale,"workspace.customerTitle");
  const {currentLink,parentLink}=workspacePosition(path,links);
  const workspaceSwitch=route.area==="admin"||route.area==="warehouse"
    ? <QuickSwitch active={route.area} warehouse={warehouseLinks[0]} admin={adminLinks[0]} demo={demo} locale={locale}/>
    : null;
  const staffRoleSummary = a?.kind==="staff"
    ? a.roles.slice(0,2).map(staffRoleLabel).join(" / ") + (a.roles.length>2?` +${a.roles.length-2}`:"")
    : "";

  return <div className={`workspace workspace-${route.area}`} lang={locale}>
    <a className="skip-link" href="#main-content">{t(locale,"a11y.skipToContent")}</a>
    <header className="workspace-top">
      <div className="workspace-brand">
        <button
          type="button"
          ref={menuToggle}
          className="workspace-menu-toggle"
          aria-expanded={mobileNavOpen}
          aria-haspopup="dialog"
          aria-controls="workspace-sidebar-nav"
          aria-label={t(locale,mobileNavOpen?"workspace.closeNavigation":"a11y.openWorkspace")}
          onClick={()=>setMobileNavOpen(v=>!v)}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            {mobileNavOpen ? <path d="M6 6l12 12M18 6L6 18"/> : <path d="M4 7h16M4 12h16M4 17h16"/>}
          </svg>
        </button>
        <Brand locale={locale}/>
        <span className="workspace-context">{route.area==="admin"?t(locale,"workspace.adminTitle"):route.area==="warehouse"?t(locale,"workspace.warehouseTitle"):t(locale,"workspace.customerBadge")}</span>
      </div>
      {isStaff && (route.area === "admin" || route.area === "warehouse") && (
        <StaffGlobalOmnibox area={route.area} locale={locale} />
      )}
      <div className="header-right">
        <WorkspaceNotificationBell area={route.area as "customer"|"warehouse"|"admin"} actor={a} locale={locale}/>
        <WorkspaceLanguageSwitcher locale={locale}/>
        {!isStaff&&a.kind==="customer"&&<Link className="workspace-account" href="/account/security" aria-current={path==="/account/security"?"page":undefined}>
          <strong title={customerAccount}>{customerAccount??t(locale,"workspace.account")}</strong>
          <span className="workspace-security-full">{t(locale,"workspace.securityLink")}</span>
          <span className="workspace-security-short">{t(locale,"workspace.securityShort")}</span>
        </Link>}
        {isStaff && a.kind==="staff" && <StaffPassword locale={locale}/>}
        {isStaff && staffRoleSummary && <Tag tone="blue">{t(locale,"workspace.rolePrefix",{roles:staffRoleSummary})}</Tag>}
        {!mobileNavOpen && workspaceSwitch}
        {demo&&isStaff&&<Tag tone="outline">{t(locale,"workspace.demoBadge")}</Tag>}
        <SignOut actor={a} locale={locale}/>
      </div>
    </header>
    {mobileNavOpen && <div className="workspace-drawer-backdrop" data-mobile-navigation-backdrop onClick={closeMobileNavigation} aria-hidden="true"/>}
    <div className={`workspace-layout${sidebarCollapsed?" sidebar-collapsed":""}`}>
      <WorkspaceNavigation
        area={route.area as "admin"|"warehouse"|"customer"}
        title={section}
        links={links}
        path={path}
        switcher={workspaceSwitch}
        demo={demo}
        mobileOpen={mobileNavOpen}
        panelRef={mobileNavigation}
        onCloseMobile={closeMobileNavigation}
        collapsed={sidebarCollapsed}
        onToggleCollapse={toggleSidebarCollapsed}
      />
      <div className="workspace-column">
        <main className={`workspace-main view-${route.view}`} id="main-content" lang={locale} tabIndex={-1}>
          {(!isStaff || (!currentLink && parentLink)) && (
            <nav className="breadcrumb" aria-label={t(locale,"a11y.breadcrumb")}>
              {isStaff ? (
                <>
                  <Link href={links[0][0]}>{section}</Link>
                  {parentLink && parentLink[0]!==links[0][0] && <><span aria-hidden="true">›</span><Link href={parentLink[0]}>{parentLink[1]}</Link></>}
                  <span aria-hidden="true">›</span><strong>{t(locale,"workspace.detailTitle")}</strong>
                </>
              ) : (
                <>
                  <Link href={localizePublicPath("/", locale)}>QC Warehouse</Link><span aria-hidden="true">›</span>
                  {links[0][0]===currentLink?.[0]?<strong>{section}</strong>:<><Link href={links[0][0]}>{section}</Link>
                    {currentLink&&<><span aria-hidden="true">›</span><strong>{currentLink[1]}</strong></>}
                    {parentLink&&parentLink[0]!==links[0][0]&&<><span aria-hidden="true">›</span><Link href={parentLink[0]}>{parentLink[1]}</Link></>}
                  </>}
                </>
              )}
            </nav>
          )}
          <WorkspaceTimeZone value={timeZone}>{content}</WorkspaceTimeZone>
        </main>
        {isStaff ? <InternalWorkspaceFooter area={route.area as "admin"|"warehouse"} demo={demo} timeZone={timeZone} locale={locale}/> : <SiteFooter locale={locale}/>}
      </div>
    </div>
  </div>;
}
