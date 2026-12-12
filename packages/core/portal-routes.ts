import { ADMIN_DIRECT_ROUTE_ROLES } from "./staff-page-roles";
import { hasStaffAccess, staffAccess } from "./staff-access";

const sampleCodeBody="(?:S[A-Z0-9]{5,8}|S-[A-Z0-9-]{1,64}|DSP-?[A-Z0-9-]{1,64})";
export const sampleCodePattern=new RegExp("^"+sampleCodeBody+"$","i");
export const customerTabs:[string,string][]=[
  ["/account","Account"],["/orders","Orders"],["/orders/new","New Inspection"],["/product-history","Product History"],["/addresses","Address Book"],["/parcels","Parcels"],["/items","Items"],["/shipments","Shipments"],["/golden-samples","Golden Samples"],
  ["/reports","Reports"],["/account/billing","Billing"],["/support","Support"],
  ["/actions","Action Required"],["/account/notifications","Notifications"],
];
const warehouseOverview=["receiver","warehouse_admin","inspector","reviewer","super_admin"] as const;
const warehouseInspectionQueue=["inspector","reviewer","warehouse_admin","super_admin"] as const;
const warehouseSyncQueue=["inspector","warehouse_admin","super_admin"] as const;
const warehouseTabs=[
  ["/wh","仓库总览",warehouseOverview, "Warehouse Overview"],
  ["/wh/scan","扫码查询",warehouseOverview, "Scan Lookup"],
  ["/wh/mobile-capture","移动工作台",["receiver","inspector","reviewer","warehouse_admin","support","finance","template_admin","super_admin"], "Mobile Workbench"],
  ["/wh/receiving","连续收货工作台",staffAccess.intake, "Receiving Workbench"],
  ["/wh/identify","拆包核身与贴标",staffAccess.intake, "Unpack and Label"],
  ["/wh/intake","收货入库",staffAccess.intake, "Receiving"],
  ["/wh/packages","包裹详情",staffAccess.intake, "Parcel Details"],
  ["/wh/samples","样品建档",staffAccess.intake, "Sample Intake"],
  ["/wh/storage","库位移转",staffAccess.intake, "Stock Transfers"],
  ["/wh/inspection","检查队列",warehouseInspectionQueue, "Inspection Queue"],
  ["/wh/execute","执行检查",warehouseInspectionQueue, "Run Inspection"],
  ["/wh/compare","比较与基准专席",warehouseInspectionQueue, "Compare and Review Samples"],
  ["/wh/sync","同步队列",warehouseSyncQueue, "Sync Queue"],
  ["/wh/review","报告复核",staffAccess.reportEditing, "Report Review"],
  ["/wh/dispatch","出库待办",staffAccess.dispatch, "Dispatch Queue"],
  ["/wh/packing","拣货合箱与打包",staffAccess.dispatch, "Pick and Pack"],
  ["/wh/shift-handover","班次交接",warehouseOverview, "Shift Handover"],
  ["/wh/dispatch-desk","寄件与逐箱交接",staffAccess.dispatch, "Shipping and Handover"],
  ["/wh/putaway","上架移库与盘点",staffAccess.intake, "Putaway and Stocktakes"],
  ["/wh/stocktakes","库存盘点",staffAccess.intake, "Stocktakes"],
  ["/wh/logistics","物流监控",staffAccess.tracking, "Tracking Monitor"],
  ["/wh/notifications","个人收件箱",warehouseOverview, "Inbox"],
] as const;
const adminTabs=[
  ["/admin","运营总览",staffAccess.administration, "Operations Overview"],
  ["/admin/orders","全部订单",staffAccess.orders, "Orders"],
  ["/admin/customers","客户档案",["super_admin"], "Customers"],
  ["/admin/tickets","客户工单",staffAccess.orders, "Support Cases"],
  ["/admin/inquiries","咨询与报价",["super_admin","reviewer"], "Inquiries and Quotes"],
  ["/admin/instructions","追加指令与授权",["super_admin"], "Additional Instructions"],
  ["/admin/notifications","消息与收件箱",["super_admin"], "Inbox"],
  ["/admin/inspections","质检与报告",["super_admin"], "Inspections and Reports"],
  ["/admin/media","媒体与证据",["super_admin","warehouse_admin","reviewer"], "Media and Evidence"],
  ["/admin/dispositions","处置与报价",["super_admin"], "Disposition and Quotes"],
  ["/admin/refunds","退款审批",["super_admin"], "Refund Approval"],
  ["/admin/payments","支付流水",["super_admin"], "Payments"],
  ["/admin/finance","财务分析",staffAccess.finance, "Financial Analytics"],
  ["/admin/reconciliation","六维守恒对账",["super_admin"], "Reconciliation"],
  ["/admin/logistics","物流监控",staffAccess.tracking, "Tracking Monitor"],
  ["/admin/incidents","库存事故",["super_admin"], "Inventory Incidents"],
  ["/admin/catalog","品类与服务",["super_admin"], "Catalog and Services"],
  ["/admin/pricing","定价配置中心",["super_admin","reviewer"], "Pricing"],
  ["/admin/knowledge","专业知识库",["super_admin","reviewer"], "Knowledge Base"],
  ["/admin/measurement-templates","动态测量模板",["super_admin","reviewer"], "Measurement Templates"],
  ["/admin/report-templates","报告模板管理",["super_admin","reviewer"], "Report Templates"],
  ["/admin/website","官网内容与SEO",["super_admin","reviewer"], "Website and SEO"],
  ["/admin/templates","检查模板",["super_admin","reviewer"], "Inspection Templates"],
  ["/admin/label-templates","标签模板与打印",["super_admin","warehouse_admin"], "Labels and Printing"],
  ["/admin/settings","仓址及模板",staffAccess.templates, "Warehouse Addresses and Templates"],
  ["/admin/storage/locations","库位管理",staffAccess.locations, "Storage Locations"],
  ["/admin/shipping-rates","运费费率",["super_admin"], "Shipping Rates"],
  ["/admin/storage-policy","仓储政策配置",["super_admin","reviewer"], "Storage Policies"],
  ["/admin/config","业务配置",["super_admin"], "Business Settings"],
  ["/admin/legal","条款管理",["super_admin"], "Legal Terms"],
  ["/admin/settings/regions","行政区划与地址版本",["super_admin"], "Region Versions"],
  ["/admin/golden-samples","确认样与保管合同",["super_admin","warehouse_admin","reviewer"], "Golden Samples and Custody"],
  ["/admin/warehouses","自营仓库",["super_admin","warehouse_admin"], "Warehouse Operations"],
  ["/admin/workstations","工位与作业资质",["super_admin","warehouse_admin"], "Workstations and Qualifications"],
  ["/admin/devices","设备准入与维护",["super_admin","warehouse_admin"], "Device Access and Maintenance"],
  ["/admin/users","员工权限",["super_admin"], "Staff Permissions"],
  ["/admin/setup","开业准备",["super_admin"], "Opening setup"],
  ["/admin/invitations","员工入离职",["super_admin"], "Staff Onboarding and Offboarding"],
  ["/admin/roles","角色授权",["super_admin"], "Role Management"],
  ["/admin/audit","审计日志",["super_admin"], "Audit Log"],
  ["/admin/operations","后台任务",["super_admin"], "Background Jobs"],
  ["/admin/monitoring","系统监控",["super_admin"], "System Monitor"],
  ["/admin/dispatch","调度与工时复验",["super_admin"], "Dispatch and Labor"],
  ["/admin/exceptions","异常与经营分析",["super_admin"], "Exceptions and Profit"],
  ["/admin/privacy","隐私请求与关户",["super_admin"], "Privacy and Closure"],
  ["/admin/backups","备份与恢复",["super_admin"], "Backup and Recovery"],
  ["/admin/integrations","第三方集成",["super_admin"], "Integrations"],
  ["/admin/integrations/payments","支付渠道配置",["super_admin"], "Payment Providers"],
  ["/admin/integrations/whatsapp","WhatsApp 通知",["super_admin"], "WhatsApp Notifications"],
  ["/admin/integrations/email","邮件服务配置",["super_admin"], "Email Configuration"],
  ["/admin/integrations/storage","对象存储配置",["super_admin"], "Object Storage"],
  ["/admin/integrations/ocr","OCR 文档识别",["super_admin"], "Document OCR"],
  ["/admin/integrations/ai","AI 与翻译服务",["super_admin"], "AI and Translation"],
  ["/admin/translations","动态翻译与审核",["super_admin","template_admin","reviewer"], "Translation Review"],
  ["/admin/integrations/logistics","物流接入",staffAccess.trackingConfiguration, "Carrier Integration"],
] as const;

const OCR_RBAC_PERMISSIONS = ["ocr.read", "ocr.configure", "ocr.test_extract", "ocr.diagnose"] as const;

export function hasOcrPagePermission(permissions?: readonly string[]): boolean {
  return Boolean(permissions?.some((p) => (OCR_RBAC_PERMISSIONS as readonly string[]).includes(p)));
}

export function staffTabs(area:"admin"|"warehouse",roles:readonly string[],permissions?:readonly string[],locale:"en-US"|"zh-CN"="zh-CN"):[string,string][] {
  return (area==="admin"?adminTabs:warehouseTabs)
    .filter(([path, , allowed])=>hasStaffAccess(roles,allowed)||(path==="/admin/integrations/ocr"&&hasOcrPagePermission(permissions))||(path==="/wh/mobile-capture"&&Boolean(permissions?.length)))
    .map(([path,label,_allowed,english])=>[path,locale==="en-US"?english:label]);
}

export function canOpenStaffPage(path:string,route:PortalRoute,roles:readonly string[],permissions?:readonly string[]) {
  if(route.area!=="admin"&&route.area!=="warehouse") return false;
  if(path==="/wh/queue"&&route.view==="warehouse") return hasStaffAccess(roles,warehouseInspectionQueue);
  if(path==="/admin/integrations/ocr"&&hasOcrPagePermission(permissions)) return true;
  if(route.view==="staff-notifications") return hasStaffAccess(roles,["receiver","inspector","reviewer","warehouse_admin","support","super_admin","template_admin","finance"]);
  if(route.view==="task"||route.view==="order-inspect"||route.view==="warehouse-compare"||route.view==="warehouse-compare-task") return hasStaffAccess(roles,["inspector","reviewer","warehouse_admin","super_admin"]);
  if(route.view==="warehouse-putaway"||route.view==="storage-move"&&"id" in route) return hasStaffAccess(roles,staffAccess.intake);
  if(route.view==="admin-inspection-template") return hasStaffAccess(roles,staffAccess.inspectionTemplates);
  if(route.view==="admin-tracking-detail") return hasStaffAccess(roles,staffAccess.tracking);
  if(route.view==="dispatch-batch") return hasStaffAccess(roles,staffAccess.dispatch);
  if(route.view==="report-qa-target") return hasStaffAccess(roles,staffAccess.reportEditing);
  if(route.view==="staff-report") return hasStaffAccess(roles,[...staffAccess.reportEditing,"support","inspector"]);
  if(route.view==="staff-tickets"||route.view==="staff-ticket"||route.view==="staff-order") return hasStaffAccess(roles,staffAccess.orders);
  if(route.view==="admin-payment"||route.view==="admin-refund") return hasStaffAccess(roles,staffAccess.finance);
  if(route.view==="admin-customer"||route.view==="admin-customers") return hasStaffAccess(roles,["super_admin","support","finance"]);
  if(route.view==="admin-inspections"||route.view==="admin-inspection-task") return hasStaffAccess(roles,["super_admin","support","inspector","reviewer","warehouse_admin"]);
  if(route.view==="admin-media"||route.view==="admin-media-detail") return hasStaffAccess(roles,["super_admin","warehouse_admin","reviewer","inspector","support","finance"]);
  if(route.view==="admin-incident") return hasStaffAccess(roles,["receiver","warehouse_admin","support","finance","super_admin"]);
  if(route.view==="admin-disposition-review") return hasStaffAccess(roles,staffAccess.orders);
  if(route.view==="admin-disposal") return hasStaffAccess(roles,["receiver","warehouse_admin","support","super_admin"]);
  if(route.view==="warehouse-camera") return hasStaffAccess(roles,warehouseInspectionQueue)||Boolean(permissions?.includes("capture_channel.control"));
  if(route.view==="warehouse-mobile") return hasStaffAccess(roles,["receiver","inspector","reviewer","warehouse_admin","support","finance","template_admin","super_admin"])||Boolean(permissions?.length);
  if(route.view==="warehouse-package"||route.view==="warehouse-item") return hasStaffAccess(roles,staffAccess.intake);
  if(route.view==="admin-inquiries") return hasStaffAccess(roles,["super_admin","support","reviewer"]);
  if(route.view==="admin-instructions") return hasStaffAccess(roles,["super_admin","support"]);
  if(route.view==="admin-label-templates") return hasStaffAccess(roles,["super_admin","warehouse_admin"]);
  const directRoles=ADMIN_DIRECT_ROUTE_ROLES[path];
  if(directRoles) return hasStaffAccess(roles,directRoles);
  return staffTabs(route.area,roles,permissions).some(([link])=>link===path);
}

export const servicePages = {
  "/services/inspection":"inspection",
  "/services/compare":"compare",
  "/services/reference":"reference_match",
} as const;
export const legalPages = {
  "/legal/terms":"terms",
  "/legal/privacy":"privacy",
  "/legal/restricted-items":"restricted_items",
  "/legal/report-notice":"report_notice",
} as const;

type Area = "public" | "customer" | "warehouse" | "admin";
type StaticView = "public-home" | "catalog" | "public-shipping-calculator" | "how-it-works" | "faq" | "report-guide" | "public-inquiry" | "legal" | "login" | "onboarding" | "account-recovery" | "staff-login" | "staff-mfa" | "customer" | "customer-cart" | "customer-manual-quotes" | "product-history" | "customer-addresses" | "customer-actions" | "customer-shipments" | "customer-golden-samples" | "warehouse" | "admin" | "admin-customers" | "admin-inspections" | "admin-media" | "admin-integrations" | "admin-translations" | "admin-knowledge" | "admin-measurement-templates" | "admin-report-templates" | "admin-pricing" | "admin-shipping-rates" | "admin-storage-policy" | "admin-website" | "admin-inquiries" | "admin-instructions" | "admin-label-templates" | "admin-reconciliation" | "admin-backups" | "admin-monitoring" | "admin-dispatch" | "admin-exceptions" | "staff-notifications" | "staff-tickets" | "logistics" | "logistics-configuration" | "storage-move" | "storage-locations" | "warehouse-scan" | "warehouse-mobile" | "warehouse-camera" | "warehouse-receiving" | "warehouse-identify" | "warehouse-compare" | "warehouse-putaway" | "warehouse-packing" | "warehouse-shift-handover" | "warehouse-dispatch-desk" | "report-desk" | "operations";
type DetailView = "storage-move" | "order" | "report" | "parcel" | "shipment" | "task" | "order-inspect" | "warehouse-compare-task" | "demo" | "warehouse-package" | "warehouse-item" | "customer-case" | "order-exception" | "staff-ticket" | "staff-order" | "admin-customer" | "admin-payment" | "admin-refund" | "admin-incident" | "admin-disposal" | "admin-disposition-review" | "admin-inspection-task" | "admin-media-detail" | "admin-tracking-detail" | "admin-inspection-template" | "order-quote" | "order-shipment" | "dispatch-batch" | "staff-report" | "report-qa-target" | "public-manual-quote";
export const orderSections={
  payment:"Payment","send-items":"Send Your Items",parcels:"Parcels",dispositions:"Item instructions",storage:"Storage","after-sales":"After-sales",
} as const;
export type OrderSection=keyof typeof orderSections;
export type PortalRoute =
  | {area:Area;view:StaticView}
  | {area:Area;view:DetailView;id:string;version?:number;section?:OrderSection;recordId?:string}
  | {area:"customer";view:"new-order"};

const fixed = new Map<string,PortalRoute>();
for(const [paths,route] of [
  [customerTabs.map(([path])=>path),{area:"customer",view:"customer"}],
  [warehouseTabs.map(([path])=>path),{area:"warehouse",view:"warehouse"}],
  [["/wh/queue"],{area:"warehouse",view:"warehouse"}],
  [adminTabs.map(([path])=>path),{area:"admin",view:"admin"}],
  [["/catalog","/categories","/pricing",...Object.keys(servicePages)],{area:"public",view:"catalog"}],
  [["/shipping-calculator"],{area:"public",view:"public-shipping-calculator"}],
  [["/legal",...Object.keys(legalPages)],{area:"public",view:"legal"}],
  [["/how-it-works"],{area:"public",view:"how-it-works"}],
  [["/faq"],{area:"public",view:"faq"}],
  [["/contact"],{area:"public",view:"public-inquiry"}],
  [["/report-guide"],{area:"public",view:"report-guide"}],
  [["/login","/signup"],{area:"public",view:"login"}],
  [["/onboarding"],{area:"public",view:"onboarding"}],
  [["/account/recovery"],{area:"public",view:"account-recovery"}],
  [["/staff/login"],{area:"public",view:"staff-login"}],
  // Dedicated activation page. Never resolve this link via CMS redirects.
  [["/staff/mfa"],{area:"public",view:"staff-mfa"}],
  [["/orders/new"],{area:"customer",view:"new-order"}],
  [["/cart"],{area:"customer",view:"customer-cart"}],
  [["/quotes","/quotes/claim"],{area:"customer",view:"customer-manual-quotes"}],
  [["/product-history"],{area:"customer",view:"product-history"}],
  [["/addresses"],{area:"customer",view:"customer-addresses"}],
  [["/account/notifications","/account/security","/billing","/notifications"],{area:"customer",view:"customer"}],
  [["/actions"],{area:"customer",view:"customer-actions"}],
  [["/admin/customers"],{area:"admin",view:"admin-customers"}],
  [["/admin/inspections"],{area:"admin",view:"admin-inspections"}],
  [["/admin/media"],{area:"admin",view:"admin-media"}],
  [["/admin/tickets","/admin/support"],{area:"admin",view:"staff-tickets"}],
  [["/admin/operations"],{area:"admin",view:"operations"}],
  [["/admin/setup","/admin/catalog","/admin/categories","/admin/templates","/admin/settings/templates","/admin/dispositions","/admin/refunds","/admin/payments","/admin/incidents","/admin/config","/admin/legal","/admin/users","/admin/invitations","/admin/roles","/admin/settings/regions","/admin/warehouses","/admin/workstations","/admin/devices"],{area:"admin",view:"admin"}],
  [["/admin/golden-samples"],{area:"admin",view:"admin"}],
  [["/admin/shipping-rates"],{area:"admin",view:"admin-shipping-rates"}],
  [["/admin/storage-policy"],{area:"admin",view:"admin-storage-policy"}],
  [["/wh/logistics"],{area:"warehouse",view:"logistics"}],
  [["/wh/notifications"],{area:"warehouse",view:"staff-notifications"}],
  [["/wh/storage","/wh/stocktakes"],{area:"warehouse",view:"storage-move"}],
  [["/wh/review"],{area:"warehouse",view:"report-desk"}],
  [["/wh/scan"],{area:"warehouse",view:"warehouse-scan"}],
  [["/wh/mobile-capture"],{area:"warehouse",view:"warehouse-mobile"}],
  [["/wh/camera"],{area:"warehouse",view:"warehouse-camera"}],
  [["/wh/receiving"],{area:"warehouse",view:"warehouse-receiving"}],
  [["/wh/identify"],{area:"warehouse",view:"warehouse-identify"}],
  [["/wh/compare"],{area:"warehouse",view:"warehouse-compare"}],
  [["/wh/putaway"],{area:"warehouse",view:"warehouse-putaway"}],
  [["/wh/packing"],{area:"warehouse",view:"warehouse-packing"}],
  [["/wh/shift-handover"],{area:"warehouse",view:"warehouse-shift-handover"}],
  [["/wh/dispatch-desk"],{area:"warehouse",view:"warehouse-dispatch-desk"}],
  [["/shipments"],{area:"customer",view:"customer-shipments"}],
  [["/golden-samples"],{area:"customer",view:"customer-golden-samples"}],
  [["/admin/storage/locations"],{area:"admin",view:"storage-locations"}],
  [["/admin/logistics"],{area:"admin",view:"logistics"}],
  [["/admin/notifications"],{area:"admin",view:"staff-notifications"}],
  [["/admin/integrations","/admin/integrations/payments","/admin/integrations/ocr","/admin/integrations/email","/admin/integrations/storage","/admin/integrations/ai"],{area:"admin",view:"admin-integrations"}],
  [["/admin/translations"],{area:"admin",view:"admin-translations"}],
  [["/admin/knowledge"],{area:"admin",view:"admin-knowledge"}],
  [["/admin/measurement-templates"],{area:"admin",view:"admin-measurement-templates"}],
  [["/admin/report-templates"],{area:"admin",view:"admin-report-templates"}],
  [["/admin/pricing"],{area:"admin",view:"admin-pricing"}],
  [["/admin/website"],{area:"admin",view:"admin-website"}],
  [["/admin/inquiries"],{area:"admin",view:"admin-inquiries"}],
  [["/admin/instructions"],{area:"admin",view:"admin-instructions"}],
  [["/admin/label-templates"],{area:"admin",view:"admin-label-templates"}],
  [["/admin/reconciliation"],{area:"admin",view:"admin-reconciliation"}],
  [["/admin/privacy"],{area:"admin",view:"admin"}],
  [["/admin/backups"],{area:"admin",view:"admin-backups"}],
  [["/admin/monitoring"],{area:"admin",view:"admin-monitoring"}],
  [["/admin/dispatch"],{area:"admin",view:"admin-dispatch"}],
  [["/admin/exceptions"],{area:"admin",view:"admin-exceptions"}],
  [["/admin/integrations/whatsapp"],{area:"admin",view:"admin-integrations"}],
  [["/admin/integrations/logistics"],{area:"admin",view:"logistics-configuration"}],
] satisfies [string[],PortalRoute][]) {
  for(const path of paths) fixed.set(path,route);
}

const publicNo = "(QW-?[A-Z0-9]{4,16})";
const uuid = "([a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})";
const details:{pattern:RegExp;area:Area;view:DetailView}[]=[
  {pattern:new RegExp("^/orders/"+publicNo+"(?:/("+Object.keys(orderSections).join("|")+"))?$"),area:"customer",view:"order"},
  {pattern:new RegExp("^/orders/"+publicNo+"/report(?:/versions/([1-9][0-9]{0,9}))?$"),area:"customer",view:"report"},
  {pattern:new RegExp("^/orders/"+publicNo+"/cases/"+uuid+"$"),area:"customer",view:"customer-case"},
  {pattern:new RegExp("^/orders/"+publicNo+"/exceptions/"+uuid+"$"),area:"customer",view:"order-exception"},
  {pattern:new RegExp("^/orders/"+publicNo+"/quotes/"+uuid+"$"),area:"customer",view:"order-quote"},
  {pattern:new RegExp("^/orders/"+publicNo+"/shipments/"+uuid+"$"),area:"customer",view:"order-shipment"},
  {pattern:new RegExp("^/support/cases/"+uuid+"$"),area:"customer",view:"customer-case"},
  {pattern:new RegExp("^/admin/(?:tickets|support)/"+uuid+"$"),area:"admin",view:"staff-ticket"},
  {pattern:new RegExp("^/admin/templates/"+uuid+"$"),area:"admin",view:"admin-inspection-template"},
  {pattern:new RegExp("^/admin/logistics/"+uuid+"$"),area:"admin",view:"admin-tracking-detail"},
  {pattern:new RegExp("^/admin/orders/"+publicNo+"$"),area:"admin",view:"staff-order"},
  {pattern:new RegExp("^/admin/customers/"+uuid+"$"),area:"admin",view:"admin-customer"},
  {pattern:new RegExp("^/admin/payments/"+uuid+"$"),area:"admin",view:"admin-payment"},
  {pattern:new RegExp("^/admin/refunds/"+uuid+"$"),area:"admin",view:"admin-refund"},
  {pattern:new RegExp("^/admin/incidents/"+uuid+"$"),area:"admin",view:"admin-incident"},
  {pattern:new RegExp("^/admin/dispositions/"+uuid+"$"),area:"admin",view:"admin-disposition-review"},
  {pattern:new RegExp("^/admin/disposals/"+uuid+"$"),area:"admin",view:"admin-disposal"},
  {pattern:new RegExp("^/admin/inspections/tasks/"+uuid+"$"),area:"admin",view:"admin-inspection-task"},
  {pattern:new RegExp("^/admin/media/"+uuid+"$"),area:"admin",view:"admin-media-detail"},
  {pattern:new RegExp("^/parcels/"+uuid+"$"),area:"customer",view:"parcel"},
  {pattern:new RegExp("^/shipments/"+uuid+"$"),area:"customer",view:"shipment"},
  {pattern:new RegExp("^/wh/orders/"+publicNo+"/inspect$"),area:"warehouse",view:"order-inspect"},
  {pattern:new RegExp("^/wh/orders/"+uuid+"/inspect$"),area:"warehouse",view:"order-inspect"},
  {pattern:new RegExp("^/wh/inspect/"+uuid+"$"),area:"warehouse",view:"task"},
  {pattern:new RegExp("^/wh/compare/"+uuid+"$"),area:"warehouse",view:"warehouse-compare-task"},
  {pattern:new RegExp("^/wh/task/"+uuid+"$"),area:"warehouse",view:"task"},
  {pattern:new RegExp("^/wh/stocktakes/"+uuid+"$"),area:"warehouse",view:"storage-move"},
  {pattern:new RegExp("^/wh/dispatch/"+uuid+"$"),area:"warehouse",view:"dispatch-batch"},
  {pattern:new RegExp("^/wh/qa/"+uuid+"$"),area:"warehouse",view:"report-qa-target"},
  {pattern:new RegExp("^/wh/review/"+uuid+"$"),area:"warehouse",view:"staff-report"},
  {pattern:/^\/wh\/packages\/(P(?:\d{5,8}|-[A-Z0-9-]{1,64}))$/,area:"warehouse",view:"warehouse-package"},
  {pattern:new RegExp("^/wh/samples/("+sampleCodeBody+")$","i"),area:"warehouse",view:"warehouse-item"},
  {pattern:new RegExp("^/checkout/demo/"+uuid+"$"),area:"customer",view:"demo"},
  {pattern:/^\/quotes\/manual\/([A-Za-z0-9_-]{32,128})$/,area:"public",view:"public-manual-quote"},
];

const EXCLUDED_ZH_PUBLIC_VIEWS = new Set<string>([
  "login",
  "staff-login",
  "staff-mfa",
  "onboarding",
  "account-recovery",
]);

export function resolvePortalRoute(path:string):PortalRoute|undefined {
  const entry=fixed.get(path);
  if(entry) return entry;
  if(path==="/zh"||path==="/zh/") return {area:"public",view:"public-home"};
  if(path.startsWith("/zh/")) {
    const base=path.slice(3)||"/";
    if(base==="/") return {area:"public",view:"public-home"};
    const zhEntry=fixed.get(base);
    if(zhEntry&&zhEntry.area==="public"&&!EXCLUDED_ZH_PUBLIC_VIEWS.has(zhEntry.view)) {
      return zhEntry;
    }
    return undefined;
  }
  for(const {pattern,area,view} of details) {
    const match=pattern.exec(path);
    if(match) {
      if(!match[2]) return {area,view,id:match[1]};
      if(view==="customer-case"||view==="order-exception"||view==="order-quote"||view==="order-shipment")return {area,view,id:match[1],recordId:match[2]};
      if(view==="order")return {area,view,id:match[1],section:match[2] as OrderSection};
      const version=Number(match[2]);
      if(version<=2147483647) return {area,view,id:match[1],version};
    }
  }
  return undefined;
}


const portalOrigin = "https://qcwarehouse.invalid";

function localPortalUrl(path:string|null|undefined) {
  if(!path?.startsWith("/")||path.startsWith("//")||path.includes("\\")||/[\u0000-\u001f\u007f]/.test(path)||path.length>2048) return null;
  const url=new URL(path,portalOrigin);
  return url.origin===portalOrigin?url:null;
}

export function customerDestination(path:string|null|undefined) {
  const url=localPortalUrl(path);
  if(!url||url.username||url.password) return null;
  for(const [k] of url.searchParams.entries()) {
    if(/token|secret|price|total|cents|amount|email|phone|golden_?sample_?id|org_?id/i.test(k)) return null;
  }
  const route=resolvePortalRoute(url.pathname);
  if(route?.area!=="customer"||route.view==="demo") return null;
  return url.pathname+url.search+url.hash;
}

export function billingChargePath(id:string) {
  const charge=encodeURIComponent(id);
  return "/account/billing?charge="+charge+"#charge-"+charge;
}

export function billingQuotePath(id:string) {
  const quote=encodeURIComponent(id);
  return "/account/billing?quote="+quote+"#quote-"+quote;
}

export function inspectionScopePath(orderNumber:string,scopeId:string) {
  return "/orders/"+encodeURIComponent(orderNumber)+"#scope-"+encodeURIComponent(scopeId);
}

export function staffDestinationArea(path:string|null|undefined) {
  const url=localPortalUrl(path);
  const area=url&&resolvePortalRoute(url.pathname)?.area;
  return area==="admin"||area==="warehouse"?area:null;
}

export function staffDestination(path:string|null|undefined,roles:readonly string[]) {
  const url=localPortalUrl(path);
  const route=url&&resolvePortalRoute(url.pathname);
  return url&&route&&canOpenStaffPage(url.pathname,route,roles)?url.pathname+url.search+url.hash:null;
}

export function staffHome(roles:readonly string[],area:"warehouse"|"admin"="admin") {
  const links=staffTabs(area,roles);
  return links[0]?.[0]??staffTabs(area==="warehouse"?"admin":"warehouse",roles)[0]?.[0];
}

export function withDestination(path:string,next:string|null|undefined) {
  if(!next) return path;
  return path+(path.includes("?")?"&":"?")+new URLSearchParams({next});
}
