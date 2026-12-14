import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";

export type ConfigDomainGroup =
  | "commercial_catalog"
  | "warehouse_logistics"
  | "finance_storage"
  | "evidence_devices"
  | "ai_i18n_cms"
  | "comms_governance";

export interface ConfigFieldSpec {
  field_id: string;
  name_zh: string;
  name_en: string;
  type: "string" | "int" | "boolean" | "json" | "enum" | "date_array" | "relation";
  unit?: string;
  scope: "global" | "warehouse" | "category" | "service" | "version" | "customer";
  default_source: string;
  is_secret: boolean;
  validation: string;
}

export interface ConfigDomainDefinition {
  domain_id: string;
  group: ConfigDomainGroup;
  name_zh: string;
  name_en: string;
  spec_ref: string;
  owner_task: string;
  admin_page_code: string;
  admin_route: string;
  authoritative_tables: string[];
  app_config_keys: string[];
  visible_roles: string[];
  editable_roles: string[];
  contains_secrets: boolean;
  requires_versioning: boolean;
  requires_sod_approval: boolean;
  historical_snapshot_protected: boolean;
  real_consumers: string[];
  fields: ConfigFieldSpec[];
}

export const GLOBAL_CONFIG_INVENTORY_DOMAINS: readonly ConfigDomainDefinition[] = [
  {
    domain_id: "entity_brand",
    group: "comms_governance",
    name_zh: "经营主体与品牌",
    name_en: "Legal Entities, Brand & Site Intake",
    spec_ref: "S12 / §90 L5021",
    owner_task: "TASK-178",
    admin_page_code: "PAGE-M31",
    admin_route: "/admin/legal",
    authoritative_tables: ["legal_entities", "terms_versions", "app_config"],
    app_config_keys: ["site.accepting_orders", "site.maintenance_notice", "site.maintenance_mode", "legal.entity", "commercial.business_owner_user_id"],
    visible_roles: ["super_admin", "finance", "support"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["submitOrder", "publicWebsite", "billingStatements", "oauthPortal"],
    fields: [
      { field_id: "site.accepting_orders", name_zh: "全站开放新单提交开关", name_en: "Site Accepting New Orders", type: "boolean", scope: "global", default_source: "default=true", is_secret: false, validation: "boolean; SoD dual super_admin" },
      { field_id: "site.maintenance_notice", name_zh: "全站维护公告配置", name_en: "Site Maintenance Notice", type: "json", scope: "global", default_source: "default disabled", is_secret: false, validation: "{ enabled, message_en, message_zh }" },
      { field_id: "legal_entities.status", name_zh: "运营法定主体状态", name_en: "Legal Entity Status", type: "enum", scope: "global", default_source: "seed 014", is_secret: false, validation: "draft|active|suspended|archived" },
      { field_id: "commercial.business_owner_user_id", name_zh: "商业批准指定业务负责人", name_en: "Designated Business Approval Owner", type: "relation", scope: "global", default_source: "unassigned", is_secret: false, validation: "active super_admin user UUID or null; dual approval" },
    ],
  },
  {
    domain_id: "warehouse_calendar",
    group: "warehouse_logistics",
    name_zh: "仓库与日历",
    name_en: "Warehouses, Receiving Addresses & Business Calendar",
    spec_ref: "S12 / §90 L5022",
    owner_task: "TASK-182",
    admin_page_code: "PAGE-M20",
    admin_route: "/admin/storage/locations",
    authoritative_tables: ["warehouses", "warehouse_addresses", "storage_locations", "app_config"],
    app_config_keys: ["calendar.holidays", "calendar.extra_workdays"],
    visible_roles: ["super_admin", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["addBusinessDays", "capacitySlaEngine", "customerOnboarding", "receivingIntake"],
    fields: [
      { field_id: "calendar.holidays", name_zh: "法定节假日", name_en: "Business Holidays", type: "date_array", unit: "YYYY-MM-DD", scope: "global", default_source: "app_config", is_secret: false, validation: "YYYY-MM-DD[]" },
      { field_id: "calendar.extra_workdays", name_zh: "调休补班日", name_en: "Extra Workdays", type: "date_array", unit: "YYYY-MM-DD", scope: "global", default_source: "app_config", is_secret: false, validation: "YYYY-MM-DD[]" },
      { field_id: "warehouse_addresses.region_id", name_zh: "默认仓址绑定行政区划", name_en: "Default Warehouse Region Link", type: "relation", scope: "warehouse", default_source: "regions", is_secret: false, validation: "active region_id or null" },
    ],
  },
  {
    domain_id: "customer_quotes",
    group: "commercial_catalog",
    name_zh: "客户与报价",
    name_en: "Customer Quotes & Validity Policy",
    spec_ref: "S12 / §90 L5023",
    owner_task: "TASK-204",
    admin_page_code: "PAGE-M09",
    admin_route: "/admin/config",
    authoritative_tables: ["app_config", "inspection_quotes", "dispatch_quote_versions"],
    app_config_keys: ["quotes.validity"],
    visible_roles: ["super_admin", "finance"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["newQuoteValidity", "createOrderQuote", "createUnifiedQuote"],
    fields: [
      { field_id: "quotes.validity.inspection_minutes", name_zh: "质检报价有效期", name_en: "Inspection Quote Validity", type: "int", unit: "minutes", scope: "global", default_source: "default=30", is_secret: false, validation: "30..43200" },
      { field_id: "quotes.validity.dispatch_minutes", name_zh: "发运报价有效期", name_en: "Dispatch Quote Validity", type: "int", unit: "minutes", scope: "global", default_source: "default=4320", is_secret: false, validation: "30..43200" },
      { field_id: "quotes.validity.storage_minutes", name_zh: "续存报价有效期", name_en: "Storage Quote Validity", type: "int", unit: "minutes", scope: "global", default_source: "default=4320", is_secret: false, validation: "30..43200" },
    ],
  },
  {
    domain_id: "commercial_pricing",
    group: "commercial_catalog",
    name_zh: "商业定价",
    name_en: "Commercial Pricing Books & Service Offers",
    spec_ref: "S12 / §90 L5024",
    owner_task: "TASK-197",
    admin_page_code: "PAGE-M22",
    admin_route: "/admin/pricing",
    authoritative_tables: ["pricing_books", "pricing_book_versions", "service_offers", "sku_prices"],
    app_config_keys: [],
    visible_roles: ["super_admin", "finance"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["getPublicPublishedPricingProjection", "createUnifiedQuote", "verifyAndLockUnifiedQuote"],
    fields: [
      { field_id: "pricing_books.latest_published_version_id", name_zh: "已发布价目表版本", name_en: "Published Pricing Book Version", type: "relation", scope: "version", default_source: "seed 031", is_secret: false, validation: "SoD + business_approved" },
      { field_id: "pricing_books.auto_volume_discount_enabled", name_zh: "批量阶梯折扣开关", name_en: "Auto Volume Discount Enabled", type: "boolean", scope: "version", default_source: "default=false", is_secret: false, validation: "requires justification if true" },
    ],
  },
  {
    domain_id: "inspection_knowledge",
    group: "commercial_catalog",
    name_zh: "检测知识库",
    name_en: "Inspection Catalog, Modules, Measurement & Knowledge",
    spec_ref: "S12 / §90 L5025",
    owner_task: "TASK-195",
    admin_page_code: "PAGE-M47",
    admin_route: "/admin/knowledge",
    authoritative_tables: ["categories", "inspection_modules", "knowledge_check_items", "measurement_templates", "measurement_template_versions"],
    app_config_keys: [],
    visible_roles: ["super_admin", "template_admin", "reviewer"],
    editable_roles: ["super_admin", "template_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["samplingCompiler", "inspectionWorkbench", "publicCatalog"],
    fields: [
      { field_id: "categories.status", name_zh: "经营品类准入状态", name_en: "Category Admission Status", type: "enum", scope: "category", default_source: "apparel ACTIVE", is_secret: false, validation: "DRAFT|ACTIVE|SUSPENDED" },
      { field_id: "inspection_modules.status", name_zh: "检测模块发布状态", name_en: "Inspection Module Status", type: "enum", scope: "version", default_source: "seed 029", is_secret: false, validation: "draft|pending_approval|published|retired" },
    ],
  },
  {
    domain_id: "labor_capacity_sla",
    group: "warehouse_logistics",
    name_zh: "工时/产能/SLA",
    name_en: "Labor Baselines, Capacity Rules & SLA Policies",
    spec_ref: "S12 / §90 L5026",
    owner_task: "TASK-199B",
    admin_page_code: "PAGE-M36",
    admin_route: "/admin/operations",
    authoritative_tables: ["labor_baseline_assumptions", "capacity_sla_policies", "capacity_sla_policy_versions"],
    app_config_keys: [],
    visible_roles: ["super_admin", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["capacitySlaEngine", "schedulingDispatch", "marginCalculation"],
    fields: [
      { field_id: "capacity_sla_policy_versions.state", name_zh: "产能 SLA 政策版本状态", name_en: "Capacity SLA Policy Version State", type: "enum", scope: "version", default_source: "seed 033", is_secret: false, validation: "SoD published immutable" },
    ],
  },
  {
    domain_id: "receiving_inventory",
    group: "warehouse_logistics",
    name_zh: "收货/库存",
    name_en: "Receiving Locations, Zones, Containers & Bin Rules",
    spec_ref: "S12 / §90 L5027",
    owner_task: "TASK-211",
    admin_page_code: "PAGE-M20",
    admin_route: "/admin/storage/locations",
    authoritative_tables: ["warehouse_zones", "storage_locations", "warehouse_containers", "packaging_consumables"],
    app_config_keys: [],
    visible_roles: ["super_admin", "warehouse_admin", "receiver"],
    editable_roles: ["super_admin", "warehouse_admin"],
    contains_secrets: false,
    requires_versioning: false,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["receivingIntake", "putawayDesk", "outboundPacking"],
    fields: [
      { field_id: "storage_locations.active", name_zh: "库位启用与容量上限", name_en: "Storage Location Active & Capacity", type: "int", unit: "units", scope: "warehouse", default_source: "seed 017", is_secret: false, validation: "capacity >= 1" },
    ],
  },
  {
    domain_id: "ordinary_storage",
    group: "finance_storage",
    name_zh: "普通仓储",
    name_en: "Ordinary Storage Policies, Free Window & Daily Rates",
    spec_ref: "S12 / §90 L5028",
    owner_task: "TASK-227",
    admin_page_code: "PAGE-M26",
    admin_route: "/admin/storage-policy",
    authoritative_tables: ["storage_policy_versions", "app_config"],
    app_config_keys: ["storage.free_days", "storage.daily_cents"],
    visible_roles: ["super_admin", "finance", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["resolveActivePublishedPolicySnapshot", "startPostReportStorageClockForRelease", "runStorageAccrualAndReminderCycle"],
    fields: [
      { field_id: "storage.free_days", name_zh: "默认免租仓储天数", name_en: "Default Free Storage Days", type: "int", unit: "days", scope: "global", default_source: "default=15", is_secret: false, validation: "1..365; SoD approved" },
      { field_id: "storage.daily_cents", name_zh: "超期日仓储基准单价", name_en: "Overdue Daily Storage Fee", type: "int", unit: "USD cents/day", scope: "global", default_source: "default=100", is_secret: false, validation: "1..50000; SoD approved" },
      { field_id: "storage_policy_versions.ordinary_free_days", name_zh: "版本化普通件免租期", name_en: "Versioned Ordinary Free Window", type: "int", unit: "days", scope: "version", default_source: "seed 065", is_secret: false, validation: "SoD publish" },
    ],
  },
  {
    domain_id: "golden_samples",
    group: "finance_storage",
    name_zh: "确认样",
    name_en: "Golden Sample Archival & Renewal Storage Policies",
    spec_ref: "S12 / §90 L5029",
    owner_task: "TASK-228",
    admin_page_code: "PAGE-M48",
    admin_route: "/admin/inspections",
    authoritative_tables: ["golden_sample_storage_policies"],
    app_config_keys: [],
    visible_roles: ["super_admin", "finance", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["goldenSampleContracts", "matchingInspection", "postClosureRenewal"],
    fields: [
      { field_id: "golden_sample_storage_policies.archival_fee_standard_cents", name_zh: "确认样建档封存费", name_en: "Golden Sample Archival Fee", type: "int", unit: "cents", scope: "version", default_source: "seed 070", is_secret: false, validation: "never 90d default free" },
    ],
  },
  {
    domain_id: "cn_regions_address",
    group: "warehouse_logistics",
    name_zh: "中国地区与地址",
    name_en: "China Administrative Regions & Address Snapshots",
    spec_ref: "S12 / §90 L5030",
    owner_task: "TASK-181",
    admin_page_code: "PAGE-M40",
    admin_route: "/admin/settings",
    authoritative_tables: ["region_dataset_versions", "regions", "region_aliases", "address_snapshots"],
    app_config_keys: [],
    visible_roles: ["super_admin", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["addressService", "freightRateRegionRules", "setAddress"],
    fields: [
      { field_id: "region_dataset_versions.status", name_zh: "全国行政区划激活数据集", name_en: "Active Region Dataset Version", type: "enum", scope: "version", default_source: "seed 016", is_secret: false, validation: "exactly 1 active version" },
    ],
  },
  {
    domain_id: "domestic_logistics",
    group: "warehouse_logistics",
    name_zh: "国内物流",
    name_en: "Domestic Freight Templates, Rules & FX Rates",
    spec_ref: "S12 / §90 L5031",
    owner_task: "TASK-223",
    admin_page_code: "PAGE-M10",
    admin_route: "/admin/shipping-rates",
    authoritative_tables: ["freight_rate_templates", "freight_rate_template_versions", "freight_rate_region_rules", "freight_fx_rates"],
    app_config_keys: [],
    visible_roles: ["super_admin", "finance", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["calculatePublicFreightPreview", "issueFormalDispatchFreightQuote", "runFreightQuoteEngine"],
    fields: [
      { field_id: "freight_rate_template_versions.volumetric_divisor", name_zh: "抛重体积除数", name_en: "Volumetric Weight Divisor", type: "int", unit: "cm³/kg", scope: "version", default_source: "seed 056", is_secret: false, validation: "positive integer" },
    ],
  },
  {
    domain_id: "dispatch_channels",
    group: "warehouse_logistics",
    name_zh: "发运方式",
    name_en: "Dispatch Exit Channels & Self-Pickup Governance",
    spec_ref: "S12 / §90 L5032",
    owner_task: "TASK-225",
    admin_page_code: "PAGE-M16",
    admin_route: "/admin/logistics",
    authoritative_tables: ["warehouse_dispatch_channel_policies", "warehouse_dispatch_channel_audits"],
    app_config_keys: [],
    visible_roles: ["super_admin", "warehouse_admin", "support"],
    editable_roles: ["super_admin", "warehouse_admin"],
    contains_secrets: false,
    requires_versioning: false,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["createConsolidationPickPackJob", "listAllowedCustomerDispatchChannels", "confirmOutboundHandover"],
    fields: [
      { field_id: "warehouse_dispatch_channel_policies.customer_self_pickup", name_zh: "客户自提渠道开关", name_en: "Customer Self-Pickup Enabled", type: "boolean", scope: "warehouse", default_source: "default=false", is_secret: false, validation: "MFA + audit log" },
    ],
  },
  {
    domain_id: "finance_billing",
    group: "finance_storage",
    name_zh: "财务",
    name_en: "Secondary Receivables, Payment Links & Reconciliation Rules",
    spec_ref: "S12 / §90 L5033",
    owner_task: "TASK-229",
    admin_page_code: "PAGE-M46",
    admin_route: "/admin/finance",
    authoritative_tables: ["receivable_obligations", "billing_payment_links", "reconciliation_scan_runs"],
    app_config_keys: [],
    visible_roles: ["super_admin", "finance"],
    editable_roles: ["super_admin", "finance"],
    contains_secrets: false,
    requires_versioning: false,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["unifiedReceivables", "sixDimReconciliation", "orderClosure"],
    fields: [
      { field_id: "receivable_obligations.merchant_instance_id", name_zh: "应收所属收款商户实例", name_en: "Receivable Merchant Instance", type: "relation", scope: "version", default_source: "primary merchant", is_secret: false, validation: "never mutate historical paid_cents down" },
    ],
  },
  {
    domain_id: "reports_evidence",
    group: "evidence_devices",
    name_zh: "报告/证据",
    name_en: "Report Templates, Studio Lighting & Evidence Retention",
    spec_ref: "S12 / §90 L5034",
    owner_task: "TASK-218",
    admin_page_code: "PAGE-M24",
    admin_route: "/admin/report-templates",
    authoritative_tables: ["report_templates", "report_template_versions", "app_config"],
    app_config_keys: ["studio.light_description"],
    visible_roles: ["super_admin", "template_admin", "reviewer"],
    editable_roles: ["super_admin", "template_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["buildCanonicalRenderDocument", "reportRenderer", "reportPublishReleases"],
    fields: [
      { field_id: "studio.light_description", name_zh: "摄影棚灯光及背景标准描述", name_en: "Studio Lighting & Background Description", type: "string", scope: "global", default_source: "app_config", is_secret: false, validation: "2..300 chars" },
    ],
  },
  {
    domain_id: "notifications_support",
    group: "comms_governance",
    name_zh: "通知/客服",
    name_en: "Notification Automation Rules, Templates & WhatsApp",
    spec_ref: "S12 / §90 L5035",
    owner_task: "TASK-231",
    admin_page_code: "PAGE-M27",
    admin_route: "/admin/notifications",
    authoritative_tables: ["notification_templates", "notification_automation_rules", "whatsapp_channel_config"],
    app_config_keys: [],
    visible_roles: ["super_admin", "support"],
    editable_roles: ["super_admin"],
    contains_secrets: true,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["emitCommunicationEvent", "whatsappWorker", "customerNotificationInbox"],
    fields: [
      { field_id: "notification_automation_rules.stop_conditions", name_zh: "自动化停止催付条件", name_en: "Automation Rule Stop Conditions", type: "json", scope: "version", default_source: "seed 073", is_secret: false, validation: "mandatory rules cannot disable" },
    ],
  },
  {
    domain_id: "ai_translation",
    group: "ai_i18n_cms",
    name_zh: "AI与翻译",
    name_en: "AI Providers, Models, Purpose Routes, Prompts & Budgets",
    spec_ref: "S12 / §90 L5036",
    owner_task: "TASK-191",
    admin_page_code: "PAGE-M42",
    admin_route: "/admin/integrations/ai",
    authoritative_tables: ["ai_provider_instances", "ai_models", "ai_purpose_routes", "ai_prompt_versions", "ai_budget_policies"],
    app_config_keys: [],
    visible_roles: ["super_admin", "template_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: true,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["aiTranslationService", "supportCenterTranslation", "batchTranslationWorker"],
    fields: [
      { field_id: "ai_purpose_routes.status", name_zh: "AI 业务用途路由发布态", name_en: "AI Purpose Route Status", type: "enum", scope: "version", default_source: "seed 026", is_secret: false, validation: "secrets never exported" },
    ],
  },
  {
    domain_id: "staff_rbac",
    group: "comms_governance",
    name_zh: "员工/权限",
    name_en: "Staff Roles, Scopes, SoD & Lifecycle",
    spec_ref: "S12 / §90 L5037",
    owner_task: "TASK-180",
    admin_page_code: "PAGE-M33",
    admin_route: "/admin/users",
    authoritative_tables: ["rbac_roles", "staff_profiles", "staff_roles"],
    app_config_keys: [],
    visible_roles: ["super_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["computeEffectiveStaffPermissions", "authorizePortalRoute", "schedulingDispatch"],
    fields: [
      { field_id: "rbac_roles.status", name_zh: "自定义角色生效态", name_en: "RBAC Role Status", type: "enum", scope: "global", default_source: "seed 015", is_secret: false, validation: "last super_admin protected" },
    ],
  },
  {
    domain_id: "devices_ops",
    group: "evidence_devices",
    name_zh: "设备与运维",
    name_en: "Warehouse Devices, Capture Access Policy & Integrations",
    spec_ref: "S12 / §90 L5038",
    owner_task: "TASK-183",
    admin_page_code: "PAGE-M35",
    admin_route: "/admin/integrations",
    authoritative_tables: ["warehouse_devices", "device_access_policies", "workstations", "app_config"],
    app_config_keys: ["disposal.production_execution_enabled"],
    visible_roles: ["super_admin", "warehouse_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: true,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["workstationLeases", "captureWebSocket", "executeDisposalAction"],
    fields: [
      { field_id: "disposal.production_execution_enabled", name_zh: "实仓实物销毁生产开关", name_en: "Production Disposal Execution Switch", type: "boolean", scope: "global", default_source: "default=false", is_secret: false, validation: "SoD + launch rehearsal" },
    ],
  },
  {
    domain_id: "payment_channels",
    group: "finance_storage",
    name_zh: "支付渠道",
    name_en: "Payment Gateway Merchant Instances & Webhooks",
    spec_ref: "S12 / §55",
    owner_task: "TASK-207A",
    admin_page_code: "PAGE-M46",
    admin_route: "/admin/integrations/payments",
    authoritative_tables: ["merchant_instances", "integration_providers"],
    app_config_keys: [],
    visible_roles: ["super_admin", "finance"],
    editable_roles: ["super_admin"],
    contains_secrets: true,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["stripeCheckout", "secondaryBilling", "webhookVerification"],
    fields: [
      { field_id: "merchant_instances.is_primary_for_new_orders", name_zh: "新单默认收款商户", name_en: "Primary Merchant Instance", type: "boolean", scope: "global", default_source: "seed 014", is_secret: false, validation: "secrets stay encrypted" },
    ],
  },
  {
    domain_id: "ocr_providers",
    group: "ai_i18n_cms",
    name_zh: "OCR",
    name_en: "OCR Provider Governance & Usage Caps",
    spec_ref: "S12 / §54",
    owner_task: "TASK-206A",
    admin_page_code: "PAGE-M45",
    admin_route: "/admin/integrations/ocr",
    authoritative_tables: ["integration_providers", "ocr_provider_usage_ledger"],
    app_config_keys: [],
    visible_roles: ["super_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: true,
    requires_versioning: false,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["ocrAdapter", "sizeChartParse", "orderMaterialOcr"],
    fields: [
      { field_id: "integration_providers.ocr", name_zh: "OCR 渠道启用与主备路由", name_en: "OCR Provider Routing", type: "json", scope: "global", default_source: "seed 010/042", is_secret: true, validation: "manual fallback preserved" },
    ],
  },
  {
    domain_id: "object_storage",
    group: "evidence_devices",
    name_zh: "对象存储",
    name_en: "Multi-Instance Object Storage & Primary Routing",
    spec_ref: "S12 / §34–40",
    owner_task: "TASK-186",
    admin_page_code: "PAGE-M21",
    admin_route: "/admin/integrations/storage",
    authoritative_tables: ["storage_instances", "storage_probe_runs"],
    app_config_keys: [],
    visible_roles: ["super_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: true,
    requires_versioning: false,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["createUploadSession", "resolveStorageReadInstance", "exportBundleStore"],
    fields: [
      { field_id: "storage_instances.storage_role", name_zh: "存储实例角色（主写入/归档/备份）", name_en: "Storage Instance Role", type: "enum", scope: "global", default_source: "seed 021", is_secret: false, validation: "old reports readable across instances" },
    ],
  },
  {
    domain_id: "i18n_locales",
    group: "ai_i18n_cms",
    name_zh: "语言",
    name_en: "Supported BCP47 Locales & Routing Preferences",
    spec_ref: "S12 / §53",
    owner_task: "TASK-190",
    admin_page_code: "PAGE-M43",
    admin_route: "/admin/translations",
    authoritative_tables: ["i18n_locales"],
    app_config_keys: [],
    visible_roles: ["super_admin", "template_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: false,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["resolveEffectiveLocale", "publicSeoHreflang", "bilingualReports"],
    fields: [
      { field_id: "i18n_locales.enabled", name_zh: "系统启用语言清单", name_en: "Enabled Locales", type: "boolean", scope: "global", default_source: "seed 024 (en-US/zh-CN)", is_secret: false, validation: "en-US and zh-CN locked core" },
    ],
  },
  {
    domain_id: "public_cms_content",
    group: "ai_i18n_cms",
    name_zh: "公开内容",
    name_en: "Website CMS Pages, SEO Metadata & Cache Publishing",
    spec_ref: "S12 / §100",
    owner_task: "TASK-203",
    admin_page_code: "PAGE-M37",
    admin_route: "/admin/website",
    authoritative_tables: ["cms_pages", "cms_page_versions", "public_sample_report_catalog"],
    app_config_keys: [],
    visible_roles: ["super_admin", "template_admin"],
    editable_roles: ["super_admin", "template_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["publicCmsRender", "publicSitemap", "publicEstimator"],
    fields: [
      { field_id: "cms_pages.active_version_id", name_zh: "已发布 CMS 页面版本", name_en: "Active CMS Page Version", type: "relation", scope: "version", default_source: "seed 036", is_secret: false, validation: "draft preview watermarks + noindex" },
    ],
  },
  {
    domain_id: "printing_labels",
    group: "evidence_devices",
    name_zh: "打印",
    name_en: "Label Templates, Printers & Print Bridge Policy",
    spec_ref: "S12 / §66",
    owner_task: "TASK-216A",
    admin_page_code: "PAGE-M25",
    admin_route: "/admin/label-templates",
    authoritative_tables: ["label_templates", "label_template_versions", "printer_device_configs"],
    app_config_keys: [],
    visible_roles: ["super_admin", "warehouse_admin", "template_admin"],
    editable_roles: ["super_admin", "warehouse_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["createPrintJob", "verifyPrintJobReadback", "bridgeDispatch"],
    fields: [
      { field_id: "label_templates.active_version_id", name_zh: "标签模板激活版本", name_en: "Active Label Template Version", type: "relation", scope: "version", default_source: "seed 049", is_secret: false, validation: "published version immutable" },
    ],
  },
  {
    domain_id: "worker_backups",
    group: "comms_governance",
    name_zh: "Worker与备份",
    name_en: "Async Worker Pools, Dead-Letter & Backup Drills",
    spec_ref: "S12 / §68–70",
    owner_task: "TASK-238A",
    admin_page_code: "PAGE-M28",
    admin_route: "/admin/backups",
    authoritative_tables: ["outbox_events", "recovery_runs", "config_consistency_audit_runs"],
    app_config_keys: ["launch.rehearsal_runs", "launch.signoff"],
    visible_roles: ["super_admin"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["workerPools", "preMigrationBackupRestore", "operationsDesk"],
    fields: [
      { field_id: "config_consistency_audit_runs", name_zh: "全局配置一致性核验批次", name_en: "Global Config Audit Runs", type: "json", scope: "global", default_source: "migration 077", is_secret: false, validation: "55000 append-only" },
    ],
  },
  {
    domain_id: "media_evidence_ops",
    group: "evidence_devices",
    name_zh: "媒体证据",
    name_en: "Media Evidence Custody, Retention & Cost Cards",
    spec_ref: "S12 / §115.7–10",
    owner_task: "TASK-188",
    admin_page_code: "PAGE-M41",
    admin_route: "/admin/media",
    authoritative_tables: ["media_evidence_records", "storage_cost_rate_cards", "privacy_retention_policies"],
    app_config_keys: [],
    visible_roles: ["super_admin", "warehouse_admin", "reviewer"],
    editable_roles: ["super_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["mediaEvidenceCenter", "privacyClosure", "sixDimReconciliation"],
    fields: [
      { field_id: "privacy_retention_policies.retention_days", name_zh: "媒体与日志依法保留期", name_en: "Retention Policy Days", type: "int", unit: "days", scope: "global", default_source: "seed 075", is_secret: false, validation: "original evidence never overwritten" },
    ],
  },
  {
    domain_id: "support_collab",
    group: "comms_governance",
    name_zh: "客服协作",
    name_en: "Support Categories, Quick Replies & Response SLA",
    spec_ref: "S12 / §65",
    owner_task: "TASK-232",
    admin_page_code: "PAGE-M04",
    admin_route: "/admin/tickets",
    authoritative_tables: ["support_categories", "support_quick_replies"],
    app_config_keys: [],
    visible_roles: ["super_admin", "support"],
    editable_roles: ["super_admin", "support"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: false,
    historical_snapshot_protected: true,
    real_consumers: ["supportCenterWorkbench", "ticketSlaAlerts", "customerTicketForm"],
    fields: [
      { field_id: "support_categories.response_sla_minutes", name_zh: "工单分类响应 SLA", name_en: "Support Category Response SLA", type: "int", unit: "minutes", scope: "category", default_source: "seed 074", is_secret: false, validation: "positive integer" },
    ],
  },
  {
    domain_id: "dynamic_translations",
    group: "ai_i18n_cms",
    name_zh: "翻译字段",
    name_en: "Dynamic Translation Registry & Human-Lock Governance",
    spec_ref: "S12 / §53.9",
    owner_task: "TASK-193",
    admin_page_code: "PAGE-M43",
    admin_route: "/admin/translations",
    authoritative_tables: ["i18n_dynamic_translations", "translation_batch_runs"],
    app_config_keys: [],
    visible_roles: ["super_admin", "template_admin"],
    editable_roles: ["super_admin", "template_admin"],
    contains_secrets: false,
    requires_versioning: true,
    requires_sod_approval: true,
    historical_snapshot_protected: true,
    real_consumers: ["catalogDynamicText", "reportTemplateCopy", "cmsBilingualCopy"],
    fields: [
      { field_id: "i18n_dynamic_translations.human_locked", name_zh: "人工精译防 AI 覆盖锁", name_en: "Human Translation Lock", type: "boolean", scope: "version", default_source: "per record", is_secret: false, validation: "AI candidate never overwrites locked text" },
    ],
  },
] as const;

export const IMMUTABLE_SAFETY_BASELINES = [
  {
    code: "TENANT_ISOLATION_LOCKED",
    name_zh: "租户/客户资产隔离不可关闭",
    name_en: "Tenant & customer asset isolation cannot be disabled by config",
    enforced_in: "orders.ts, customer reads, privacy-closure.ts, reconciliation",
  },
  {
    code: "ORIGINAL_EVIDENCE_IMMUTABLE",
    name_zh: "原图与质检核心证据不可覆写",
    name_en: "Original media assets and published inspection evidence are append-only",
    enforced_in: "001_initial.sql, 022/060/063 triggers (SQLSTATE 55000)",
  },
  {
    code: "INDEPENDENT_QA_REQUIRED",
    name_zh: "报告独立 QA 与双人审校不可关闭",
    name_en: "Independent QA review & SoD cannot be bypassed via config toggle",
    enforced_in: "report-qa.ts, pricing-engine.ts, report-templates.ts",
  },
  {
    code: "PAYMENT_SERVER_VERIFIED",
    name_zh: "收款确认严格依赖服务端回调核验",
    name_en: "Payment settlement relies exclusively on server-verified webhooks/events",
    enforced_in: "payments.ts, unified-receivables.ts",
  },
  {
    code: "NO_RAW_SQL_OR_ENV_EDIT",
    name_zh: "禁止从业务配置台执行任意 SQL 或篡改部署密钥",
    name_en: "Arbitrary SQL execution, secret export, and env overrides are strictly blocked",
    enforced_in: "global-config-inventory.ts, http.ts",
  },
] as const;

const ymdArray = z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(366);
const minutesSchema = z.number().int().min(30).max(43_200);

export interface GovernedConfigDef {
  key: string;
  domain_id: string;
  name_zh: string;
  name_en: string;
  requires_sod: boolean;
  default_value: unknown;
  schema: z.ZodType<unknown>;
  real_consumers: string[];
}

export const GOVERNED_APP_CONFIG_DEFS: Record<string, GovernedConfigDef> = {
  "commercial.business_owner_user_id": {
    key: "commercial.business_owner_user_id",
    domain_id: "entity_brand",
    name_zh: "商业批准指定业务负责人",
    name_en: "Designated Business Approval Owner",
    requires_sod: true,
    default_value: null,
    schema: z.uuid().nullable(),
    real_consumers: ["commercialApproval.prepareCommercialApprovalPackage", "commercialApproval.decideCommercialApprovalPackage"],
  },
  "quotes.validity": {
    key: "quotes.validity",
    domain_id: "customer_quotes",
    name_zh: "三类自动报价有效期（分钟）",
    name_en: "Quote Validity Durations (Minutes)",
    requires_sod: false,
    default_value: { inspection_minutes: 30, dispatch_minutes: 4320, storage_minutes: 4320 },
    schema: z.object({
      inspection_minutes: minutesSchema,
      dispatch_minutes: minutesSchema,
      storage_minutes: minutesSchema,
    }).strict(),
    real_consumers: ["newQuoteValidity", "orders.createQuote", "dispatch.quoteBatch"],
  },
  "calendar.holidays": {
    key: "calendar.holidays",
    domain_id: "warehouse_calendar",
    name_zh: "法定节假日列表",
    name_en: "Business Calendar Holidays",
    requires_sod: false,
    default_value: [],
    schema: ymdArray,
    real_consumers: ["addBusinessDays", "capacity-sla-engine", "sampling-compiler", "reads"],
  },
  "calendar.extra_workdays": {
    key: "calendar.extra_workdays",
    domain_id: "warehouse_calendar",
    name_zh: "调休补班工作日列表",
    name_en: "Business Calendar Extra Workdays",
    requires_sod: false,
    default_value: [],
    schema: ymdArray,
    real_consumers: ["addBusinessDays", "capacity-sla-engine", "sampling-compiler", "reads"],
  },
  "studio.light_description": {
    key: "studio.light_description",
    domain_id: "reports_evidence",
    name_zh: "摄影棚灯光及标准背景描述",
    name_en: "Studio Lighting & Background Description",
    requires_sod: false,
    default_value: "5500K CRI>=95 studio LED softbox against neutral matte gray backdrop.",
    schema: z.string().trim().min(2).max(300),
    real_consumers: ["reportAssembler", "reportRenderer"],
  },
  "site.maintenance_notice": {
    key: "site.maintenance_notice",
    domain_id: "entity_brand",
    name_zh: "全站维护公告提醒",
    name_en: "Site Maintenance Banner Notice",
    requires_sod: false,
    default_value: { enabled: false, message_en: "", message_zh: "" },
    schema: z.object({
      enabled: z.boolean(),
      message_en: z.string().trim().max(400),
      message_zh: z.string().trim().max(400),
    }).strict(),
    real_consumers: ["publicWebsite", "customerPortalBanner"],
  },
  "site.accepting_orders": {
    key: "site.accepting_orders",
    domain_id: "entity_brand",
    name_zh: "全站新单提交总闸（需双人复核）",
    name_en: "Site Accepting New Order Submissions (SoD)",
    requires_sod: true,
    default_value: true,
    schema: z.boolean(),
    real_consumers: ["orders.submitOrder (does not affect existing reports/billing/tickets)"],
  },
  "site.maintenance_mode": {
    key: "site.maintenance_mode",
    domain_id: "entity_brand",
    name_zh: "全站后台任务维护暂停总闸（需双人复核）",
    name_en: "Site Worker Maintenance Pause Switch (SoD)",
    requires_sod: true,
    default_value: false,
    schema: z.boolean(),
    real_consumers: ["worker.workPoolOnce", "workerRuntime.runScheduledJobCheckpoints", "reportRenderer", "operationsDesk"],
  },
  "storage.free_days": {
    key: "storage.free_days",
    domain_id: "ordinary_storage",
    name_zh: "普通仓储默认免租天数（需双人复核）",
    name_en: "Ordinary Storage Default Free Days (SoD)",
    requires_sod: true,
    default_value: 15,
    schema: z.number().int().min(1).max(365),
    real_consumers: ["inspection.completeTaskStorageFallback", "ordinaryStoragePolicy"],
  },
  "storage.daily_cents": {
    key: "storage.daily_cents",
    domain_id: "ordinary_storage",
    name_zh: "普通仓储超期日费（美分/件/天，需双人复核）",
    name_en: "Ordinary Storage Daily Rate Cents (SoD)",
    requires_sod: true,
    default_value: 100,
    schema: z.number().int().min(1).max(50_000),
    real_consumers: ["dispatch.calculateStorageOverdue", "ordinaryStorageAccrual"],
  },
  "disposal.production_execution_enabled": {
    key: "disposal.production_execution_enabled",
    domain_id: "devices_ops",
    name_zh: "生产级物理销毁执行开关（需双人复核）",
    name_en: "Production Disposal Execution Switch (SoD)",
    requires_sod: true,
    default_value: false,
    schema: z.boolean(),
    real_consumers: ["storage.executeDisposal", "operations.launchReadiness"],
  },
};

function isForbiddenSafetyOrSecretKey(key: string): boolean {
  return /^(security|safety|qa\.bypass|tenant\.|env\.|secret\.|sql\.|database\.|jwt\.|hmac\.)/i.test(key)
    || /(secret|password|token|private_key|bypass)/i.test(key);
}

function assertValidGovernedKey(key: string): GovernedConfigDef {
  if (isForbiddenSafetyOrSecretKey(key)) {
    guard(false, "CONFIG_SAFETY_BASELINE_IMMUTABLE", "Security, tenant isolation, QA, secret, and env keys cannot be mutated via config center.", 403);
  }
  const def = GOVERNED_APP_CONFIG_DEFS[key];
  guard(def, "CONFIG_KEY_UNSUPPORTED", `Unsupported configuration key '${key}'. Use the authoritative domain module or a governed key.`, 422);
  return def;
}

async function bumpCacheGeneration(db: DB): Promise<number> {
  const row = (
    await db.query<{ value: unknown }>(
      `INSERT INTO app_config (key, value, updated_at)
       VALUES ('config.cache_generation', '1'::jsonb, now())
       ON CONFLICT (key) DO UPDATE
       SET value = to_jsonb(GREATEST(1, COALESCE((app_config.value)::text::bigint, 0) + 1)),
           updated_at = clock_timestamp()
       RETURNING value`,
    )
  ).rows[0];
  return Number(row?.value ?? 1);
}

async function getCurrentCacheGeneration(db: Pick<DB, "query">): Promise<number> {
  const row = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'config.cache_generation'`)).rows[0];
  const n = Number(row?.value ?? 1);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

export async function assertSiteAcceptingOrders(db: Pick<DB, "query">): Promise<void> {
  const row = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'site.accepting_orders'`)).rows[0];
  if (row && row.value === false) {
    guard(
      false,
      "SITE_NOT_ACCEPTING_ORDERS",
      "New order submissions are temporarily paused by site maintenance policy. Existing orders, reports, billing, and tickets remain accessible.",
      503,
    );
  }
}

export async function getStudioLightDescription(db: Pick<DB, "query">): Promise<string> {
  const row = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'studio.light_description'`)).rows[0];
  const parsed = GOVERNED_APP_CONFIG_DEFS["studio.light_description"].schema.safeParse(row?.value);
  return parsed.success
    ? (parsed.data as string)
    : (GOVERNED_APP_CONFIG_DEFS["studio.light_description"].default_value as string);
}

export async function getSiteMaintenanceNotice(
  db: Pick<DB, "query">,
): Promise<{ enabled: boolean; message_en: string; message_zh: string }> {
  const row = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'site.maintenance_notice'`)).rows[0];
  const parsed = GOVERNED_APP_CONFIG_DEFS["site.maintenance_notice"].schema.safeParse(row?.value);
  return parsed.success
    ? (parsed.data as { enabled: boolean; message_en: string; message_zh: string })
    : (GOVERNED_APP_CONFIG_DEFS["site.maintenance_notice"].default_value as { enabled: boolean; message_en: string; message_zh: string });
}

export async function recordDirectConfigPublishVersion(
  db: DB,
  actor: Actor,
  input: {
    key: string;
    domain_id: string;
    value: unknown;
    previous_value: unknown;
    reason: string;
  },
): Promise<{ version: number; cache_generation: number }> {
  const maxVer =
    (
      await db.query<{ m: number }>(
        `SELECT COALESCE(MAX(version), 0)::int AS m FROM app_config_versions WHERE config_key = $1`,
        [input.key],
      )
    ).rows[0]?.m ?? 0;
  const nextVer = maxVer + 1;
  const nextGen = await bumpCacheGeneration(db);
  await db.query(
    `UPDATE app_config_versions SET status = 'superseded' WHERE config_key = $1 AND status = 'published'`,
    [input.key],
  );
  await db.query(
    `INSERT INTO app_config_versions (
       id, config_key, domain_id, version, status, value_json, previous_value_json,
       change_reason, requires_sod, authored_by, published_by, published_at, cache_generation
     ) VALUES ($1, $2, $3, $4, 'published', $5::jsonb, $6::jsonb, $7, false, $8, $8, now(), $9)`,
    [
      uuid(),
      input.key,
      input.domain_id,
      nextVer,
      JSON.stringify(input.value),
      JSON.stringify(input.previous_value),
      input.reason.slice(0, 600),
      actor.id,
      nextGen,
    ],
  );
  return { version: nextVer, cache_generation: nextGen };
}

interface DomainProbeResult {
  domain_id: string;
  live_status: "configured" | "draft_only" | "unconfigured";
  consistent: boolean;
  published_or_active_count: number;
  draft_or_pending_count: number;
  note: string;
}

async function probeAllDomains(db: Pick<DB, "query">): Promise<DomainProbeResult[]> {
  const entityRow = await db.query<{ active: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active, COUNT(*)::int AS total FROM legal_entities`);
  const termsRow = await db.query<{ active: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE effective_at IS NOT NULL)::int AS active, COUNT(*)::int AS total FROM terms_versions`);
  const whRow = await db.query<{ active: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active, COUNT(*)::int AS total FROM warehouses`);
  const addrRow = await db.query<{ def_cnt: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE is_default AND active)::int AS def_cnt, COUNT(*)::int AS total FROM warehouse_addresses`);
  const badAddrRegionRow = await db.query<{ bad_cnt: number }>(
    `SELECT COUNT(*)::int AS bad_cnt FROM warehouse_addresses wa
     LEFT JOIN regions rg ON rg.id = wa.region_id
     LEFT JOIN region_dataset_versions rdv ON rdv.id = rg.version_id
     WHERE wa.region_id IS NOT NULL AND (rg.id IS NULL OR rg.status <> 'active' OR rdv.status <> 'active')`,
  );
  const calRow = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM app_config WHERE key IN ('calendar.holidays', 'calendar.extra_workdays')`);
  const quotePolRow = await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'quotes.validity'`);
  const pricingRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM pricing_books`);
  const catRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS pub, COUNT(*)::int AS total FROM categories`);
  const knowRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM inspection_modules`);
  const slaRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE state = 'PUBLISHED')::int AS pub, COUNT(*)::int AS total FROM capacity_sla_policy_versions`);
  const locRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE active)::int AS pub, COUNT(*)::int AS total FROM storage_locations`);
  const storagePolRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM storage_policy_versions`);
  const goldenPolRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM golden_sample_storage_policies`);
  const regionVerRow = await db.query<{ active: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active, COUNT(*)::int AS total FROM region_dataset_versions`);
  const freightRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM freight_rate_template_versions`);
  const dispChRow = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM warehouse_dispatch_channel_policies`);
  const reconRow = await db.query<{ rec_cnt: number; link_cnt: number; scan_cnt: number; open_disc: number }>(
    `SELECT (SELECT COUNT(*)::int FROM receivable_obligations) AS rec_cnt,
            (SELECT COUNT(*)::int FROM billing_payment_links) AS link_cnt,
            (SELECT COUNT(*)::int FROM reconciliation_scan_runs) AS scan_cnt,
            (SELECT COUNT(*)::int FROM reconciliation_discrepancies WHERE status = 'open') AS open_disc`,
  );
  const repTplRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM report_template_versions`);
  const notifRuleRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published' AND enabled)::int AS pub, COUNT(*)::int AS total FROM notification_automation_rules`);
  const aiRouteRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM ai_purpose_routes`);
  const rbacRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS pub, COUNT(*)::int AS total FROM rbac_roles`);
  const devRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE approval_status = 'approved')::int AS pub, COUNT(*)::int AS total FROM warehouse_devices`);
  const merchRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'accepting_new')::int AS pub, COUNT(*)::int AS total FROM merchant_instances`);
  const ocrRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE enabled)::int AS pub, COUNT(*)::int AS total FROM integration_providers WHERE domain = 'ocr'`);
  const storeInstRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE lifecycle_state = 'active')::int AS pub, COUNT(*)::int AS total FROM storage_instances`);
  const localeRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE enabled)::int AS pub, COUNT(*)::int AS total FROM i18n_locales`);
  const cmsRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE state = 'PUBLISHED')::int AS pub, COUNT(*)::int AS total FROM cms_page_versions`);
  const labelRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM label_template_versions`);
  const workerOutboxRow = await db.query<{ dead_cnt: number; recovery_cnt: number; audit_cnt: number }>(
    `SELECT (SELECT COUNT(*)::int FROM outbox_events WHERE processed_at IS NULL AND attempts >= 5) AS dead_cnt,
            (SELECT COUNT(*)::int FROM recovery_runs) AS recovery_cnt,
            (SELECT COUNT(*)::int FROM config_consistency_audit_runs) AS audit_cnt`,
  );
  const mediaOpsRow = await db.query<{ ret_cnt: number; card_cnt: number; open_anom: number }>(
    `SELECT (SELECT COUNT(*)::int FROM privacy_retention_policies) AS ret_cnt,
            (SELECT COUNT(*)::int FROM storage_cost_rate_cards) AS card_cnt,
            (SELECT COUNT(*)::int FROM media_reconciliation_anomalies WHERE status = 'open') AS open_anom`,
  );
  const supportCatRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE enabled)::int AS pub, COUNT(*)::int AS total FROM support_categories`);
  const dynTrRow = await db.query<{ pub: number; total: number }>(`SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS pub, COUNT(*)::int AS total FROM i18n_dynamic_translations`);

  const toStatus = (pub: number, total: number): "configured" | "draft_only" | "unconfigured" =>
    pub > 0 ? "configured" : total > 0 ? "draft_only" : "unconfigured";

  const badRegionLinks = badAddrRegionRow.rows[0]?.bad_cnt ?? 0;
  const activeRegionVer = regionVerRow.rows[0]?.active ?? 0;

  return [
    {
      domain_id: "entity_brand",
      live_status: toStatus(Math.min(entityRow.rows[0].active, termsRow.rows[0].active), entityRow.rows[0].total + termsRow.rows[0].total),
      consistent: entityRow.rows[0].active <= 0 || termsRow.rows[0].active > 0,
      published_or_active_count: entityRow.rows[0].active + termsRow.rows[0].active,
      draft_or_pending_count: Math.max(0, (entityRow.rows[0].total - entityRow.rows[0].active) + (termsRow.rows[0].total - termsRow.rows[0].active)),
      note: `legal_entities=${entityRow.rows[0].active}/${entityRow.rows[0].total}, published_terms=${termsRow.rows[0].active}/${termsRow.rows[0].total}`,
    },
    {
      domain_id: "warehouse_calendar",
      live_status: toStatus(addrRow.rows[0].def_cnt === 1 ? Math.max(1, whRow.rows[0].active) : 0, whRow.rows[0].total + addrRow.rows[0].total + calRow.rows[0].cnt),
      consistent: addrRow.rows[0].def_cnt <= 1 && badRegionLinks === 0,
      published_or_active_count: whRow.rows[0].active + addrRow.rows[0].def_cnt,
      draft_or_pending_count: Math.max(0, addrRow.rows[0].total - addrRow.rows[0].def_cnt),
      note: `default_addr=${addrRow.rows[0].def_cnt}, warehouses=${whRow.rows[0].active}, bad_region_links=${badRegionLinks}`,
    },
    (() => {
      const explicitRow = quotePolRow.rows[0];
      const quoteValid = explicitRow ? GOVERNED_APP_CONFIG_DEFS["quotes.validity"].schema.safeParse(explicitRow.value).success : true;
      return {
        domain_id: "customer_quotes",
        live_status: explicitRow && quoteValid ? "configured" : "unconfigured",
        consistent: quoteValid,
        published_or_active_count: explicitRow && quoteValid ? 1 : 0,
        draft_or_pending_count: 0,
        note: explicitRow
          ? quoteValid
            ? "explicit app_config quotes.validity"
            : "malformed quotes.validity in app_config (503 QUOTE_POLICY_INVALID)"
          : "unconfigured explicit row (runtime uses 30/4320/4320 default)",
      };
    })(),
    {
      domain_id: "commercial_pricing",
      live_status: toStatus(pricingRow.rows[0].pub, pricingRow.rows[0].total),
      consistent: true,
      published_or_active_count: pricingRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, pricingRow.rows[0].total - pricingRow.rows[0].pub),
      note: `published_books=${pricingRow.rows[0].pub}/${pricingRow.rows[0].total}`,
    },
    {
      domain_id: "inspection_knowledge",
      live_status: toStatus(catRow.rows[0].pub + knowRow.rows[0].pub, catRow.rows[0].total + knowRow.rows[0].total),
      consistent: true,
      published_or_active_count: catRow.rows[0].pub + knowRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, (catRow.rows[0].total - catRow.rows[0].pub) + (knowRow.rows[0].total - knowRow.rows[0].pub)),
      note: `active_categories=${catRow.rows[0].pub}, published_modules=${knowRow.rows[0].pub}`,
    },
    {
      domain_id: "labor_capacity_sla",
      live_status: toStatus(slaRow.rows[0].pub, slaRow.rows[0].total),
      consistent: true,
      published_or_active_count: slaRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, slaRow.rows[0].total - slaRow.rows[0].pub),
      note: `published_sla_versions=${slaRow.rows[0].pub}/${slaRow.rows[0].total}`,
    },
    {
      domain_id: "receiving_inventory",
      live_status: toStatus(locRow.rows[0].pub, locRow.rows[0].total),
      consistent: true,
      published_or_active_count: locRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, locRow.rows[0].total - locRow.rows[0].pub),
      note: `active_storage_locations=${locRow.rows[0].pub}/${locRow.rows[0].total}`,
    },
    {
      domain_id: "ordinary_storage",
      live_status: toStatus(storagePolRow.rows[0].pub, storagePolRow.rows[0].total),
      consistent: true,
      published_or_active_count: storagePolRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, storagePolRow.rows[0].total - storagePolRow.rows[0].pub),
      note: `published_storage_policies=${storagePolRow.rows[0].pub}/${storagePolRow.rows[0].total}`,
    },
    {
      domain_id: "golden_samples",
      live_status: toStatus(goldenPolRow.rows[0].pub, goldenPolRow.rows[0].total),
      consistent: true,
      published_or_active_count: goldenPolRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, goldenPolRow.rows[0].total - goldenPolRow.rows[0].pub),
      note: `published_golden_policies=${goldenPolRow.rows[0].pub}/${goldenPolRow.rows[0].total}`,
    },
    {
      domain_id: "cn_regions_address",
      live_status: toStatus(activeRegionVer, regionVerRow.rows[0].total),
      consistent: activeRegionVer <= 1 && badRegionLinks === 0,
      published_or_active_count: activeRegionVer,
      draft_or_pending_count: Math.max(0, regionVerRow.rows[0].total - activeRegionVer),
      note: `active_region_datasets=${activeRegionVer}, invalid_warehouse_address_region_links=${badRegionLinks}`,
    },
    {
      domain_id: "domestic_logistics",
      live_status: toStatus(freightRow.rows[0].pub, freightRow.rows[0].total),
      consistent: true,
      published_or_active_count: freightRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, freightRow.rows[0].total - freightRow.rows[0].pub),
      note: `published_freight_versions=${freightRow.rows[0].pub}/${freightRow.rows[0].total}`,
    },
    {
      domain_id: "dispatch_channels",
      live_status: dispChRow.rows[0].cnt > 0 ? "configured" : "unconfigured",
      consistent: true,
      published_or_active_count: dispChRow.rows[0].cnt,
      draft_or_pending_count: 0,
      note: `warehouse_channel_policies=${dispChRow.rows[0].cnt}`,
    },
    {
      domain_id: "finance_billing",
      live_status: (reconRow.rows[0].rec_cnt + reconRow.rows[0].link_cnt + reconRow.rows[0].scan_cnt) > 0 ? "configured" : "unconfigured",
      consistent: reconRow.rows[0].open_disc === 0,
      published_or_active_count: reconRow.rows[0].rec_cnt + reconRow.rows[0].link_cnt + reconRow.rows[0].scan_cnt,
      draft_or_pending_count: reconRow.rows[0].open_disc,
      note: `receivables=${reconRow.rows[0].rec_cnt}, payment_links=${reconRow.rows[0].link_cnt}, recon_scans=${reconRow.rows[0].scan_cnt}, open_discrepancies=${reconRow.rows[0].open_disc}`,
    },
    {
      domain_id: "reports_evidence",
      live_status: toStatus(repTplRow.rows[0].pub, repTplRow.rows[0].total),
      consistent: true,
      published_or_active_count: repTplRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, repTplRow.rows[0].total - repTplRow.rows[0].pub),
      note: `published_report_templates=${repTplRow.rows[0].pub}/${repTplRow.rows[0].total}`,
    },
    {
      domain_id: "notifications_support",
      live_status: toStatus(notifRuleRow.rows[0].pub, notifRuleRow.rows[0].total),
      consistent: true,
      published_or_active_count: notifRuleRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, notifRuleRow.rows[0].total - notifRuleRow.rows[0].pub),
      note: `enabled_notification_rules=${notifRuleRow.rows[0].pub}/${notifRuleRow.rows[0].total}`,
    },
    {
      domain_id: "ai_translation",
      live_status: toStatus(aiRouteRow.rows[0].pub, aiRouteRow.rows[0].total),
      consistent: true,
      published_or_active_count: aiRouteRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, aiRouteRow.rows[0].total - aiRouteRow.rows[0].pub),
      note: `published_ai_routes=${aiRouteRow.rows[0].pub}/${aiRouteRow.rows[0].total}`,
    },
    {
      domain_id: "staff_rbac",
      live_status: toStatus(rbacRow.rows[0].pub, rbacRow.rows[0].total),
      consistent: true,
      published_or_active_count: rbacRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, rbacRow.rows[0].total - rbacRow.rows[0].pub),
      note: `active_rbac_roles=${rbacRow.rows[0].pub}/${rbacRow.rows[0].total}`,
    },
    {
      domain_id: "devices_ops",
      live_status: toStatus(devRow.rows[0].pub, devRow.rows[0].total),
      consistent: true,
      published_or_active_count: devRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, devRow.rows[0].total - devRow.rows[0].pub),
      note: `approved_devices=${devRow.rows[0].pub}/${devRow.rows[0].total}`,
    },
    {
      domain_id: "payment_channels",
      live_status: toStatus(merchRow.rows[0].pub, merchRow.rows[0].total),
      consistent: true,
      published_or_active_count: merchRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, merchRow.rows[0].total - merchRow.rows[0].pub),
      note: `accepting_payment_merchants=${merchRow.rows[0].pub}/${merchRow.rows[0].total}`,
    },
    {
      domain_id: "ocr_providers",
      live_status: toStatus(ocrRow.rows[0].pub, ocrRow.rows[0].total),
      consistent: true,
      published_or_active_count: ocrRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, ocrRow.rows[0].total - ocrRow.rows[0].pub),
      note: `enabled_ocr_providers=${ocrRow.rows[0].pub}/${ocrRow.rows[0].total}`,
    },
    {
      domain_id: "object_storage",
      live_status: toStatus(storeInstRow.rows[0].pub, storeInstRow.rows[0].total),
      consistent: true,
      published_or_active_count: storeInstRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, storeInstRow.rows[0].total - storeInstRow.rows[0].pub),
      note: `active_storage_instances=${storeInstRow.rows[0].pub}/${storeInstRow.rows[0].total}`,
    },
    {
      domain_id: "i18n_locales",
      live_status: toStatus(localeRow.rows[0].pub, localeRow.rows[0].total),
      consistent: localeRow.rows[0].pub >= 2,
      published_or_active_count: localeRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, localeRow.rows[0].total - localeRow.rows[0].pub),
      note: `enabled_locales=${localeRow.rows[0].pub}/${localeRow.rows[0].total}`,
    },
    {
      domain_id: "public_cms_content",
      live_status: toStatus(cmsRow.rows[0].pub, cmsRow.rows[0].total),
      consistent: true,
      published_or_active_count: cmsRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, cmsRow.rows[0].total - cmsRow.rows[0].pub),
      note: `published_cms_versions=${cmsRow.rows[0].pub}/${cmsRow.rows[0].total}`,
    },
    {
      domain_id: "printing_labels",
      live_status: toStatus(labelRow.rows[0].pub, labelRow.rows[0].total),
      consistent: true,
      published_or_active_count: labelRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, labelRow.rows[0].total - labelRow.rows[0].pub),
      note: `published_label_versions=${labelRow.rows[0].pub}/${labelRow.rows[0].total}`,
    },
    {
      domain_id: "worker_backups",
      live_status: ((workerOutboxRow.rows[0]?.recovery_cnt ?? 0) + (workerOutboxRow.rows[0]?.audit_cnt ?? 0)) > 0 ? "configured" : "unconfigured",
      consistent: (workerOutboxRow.rows[0]?.dead_cnt ?? 0) === 0,
      published_or_active_count: (workerOutboxRow.rows[0]?.recovery_cnt ?? 0) + (workerOutboxRow.rows[0]?.audit_cnt ?? 0),
      draft_or_pending_count: workerOutboxRow.rows[0]?.dead_cnt ?? 0,
      note: `dead_outbox=${workerOutboxRow.rows[0]?.dead_cnt ?? 0}, recovery_runs=${workerOutboxRow.rows[0]?.recovery_cnt ?? 0}, config_audits=${workerOutboxRow.rows[0]?.audit_cnt ?? 0}`,
    },
    {
      domain_id: "media_evidence_ops",
      live_status: toStatus(mediaOpsRow.rows[0]?.ret_cnt ?? 0, (mediaOpsRow.rows[0]?.ret_cnt ?? 0) + (mediaOpsRow.rows[0]?.card_cnt ?? 0)),
      consistent: (mediaOpsRow.rows[0]?.open_anom ?? 0) === 0,
      published_or_active_count: (mediaOpsRow.rows[0]?.ret_cnt ?? 0) + (mediaOpsRow.rows[0]?.card_cnt ?? 0),
      draft_or_pending_count: mediaOpsRow.rows[0]?.open_anom ?? 0,
      note: `retention_policies=${mediaOpsRow.rows[0]?.ret_cnt ?? 0}, cost_rate_cards=${mediaOpsRow.rows[0]?.card_cnt ?? 0}, open_media_anoms=${mediaOpsRow.rows[0]?.open_anom ?? 0}`,
    },
    {
      domain_id: "support_collab",
      live_status: toStatus(supportCatRow.rows[0].pub, supportCatRow.rows[0].total),
      consistent: true,
      published_or_active_count: supportCatRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, supportCatRow.rows[0].total - supportCatRow.rows[0].pub),
      note: `enabled_support_categories=${supportCatRow.rows[0].pub}/${supportCatRow.rows[0].total}`,
    },
    {
      domain_id: "dynamic_translations",
      live_status: toStatus(dynTrRow.rows[0].pub, dynTrRow.rows[0].total),
      consistent: true,
      published_or_active_count: dynTrRow.rows[0].pub,
      draft_or_pending_count: Math.max(0, dynTrRow.rows[0].total - dynTrRow.rows[0].pub),
      note: `published_dynamic_translations=${dynTrRow.rows[0].pub}/${dynTrRow.rows[0].total}`,
    },
  ];
}

export async function getGlobalConfigInventory(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const probes = await probeAllDomains(db);
  const appRows = await db.query<{ key: string; value: unknown; updated_at: Date }>(`SELECT key, value, updated_at FROM app_config`);
  const pendingVersions = await db.query(
    `SELECT v.*, u.display_name AS authored_by_name
     FROM app_config_versions v
     LEFT JOIN users u ON u.id = v.authored_by
     WHERE v.status IN ('draft', 'pending_approval')
     ORDER BY v.created_at DESC
     LIMIT 50`,
  );
  const auditRuns = await db.query(`SELECT * FROM config_consistency_audit_runs ORDER BY created_at DESC LIMIT 10`);
  const cacheGen = await getCurrentCacheGeneration(db);

  const liveMap = new Map(appRows.rows.map((r) => [r.key, { value: r.value, updated_at: r.updated_at.toISOString() }]));
  const probeMap = new Map(probes.map((p) => [p.domain_id, p]));

  const domains = GLOBAL_CONFIG_INVENTORY_DOMAINS.map((d) => {
    const p = probeMap.get(d.domain_id);
    return {
      ...d,
      live_status: p?.live_status ?? "unconfigured",
      consistent: p?.consistent ?? false,
      published_or_active_count: p?.published_or_active_count ?? 0,
      draft_or_pending_count: p?.draft_or_pending_count ?? 0,
      status_note: p?.note ?? "",
    };
  });

  const governed_keys = Object.values(GOVERNED_APP_CONFIG_DEFS).map((def) => {
    const live = liveMap.get(def.key);
    return {
      key: def.key,
      domain_id: def.domain_id,
      name_zh: def.name_zh,
      name_en: def.name_en,
      requires_sod: def.requires_sod,
      default_value: def.default_value,
      live_value: live ? live.value : def.default_value,
      is_explicitly_set: Boolean(live),
      updated_at: live?.updated_at ?? null,
      real_consumers: def.real_consumers,
    };
  });

  return {
    total_domains: domains.length,
    cache_generation: cacheGen,
    domains,
    governed_keys,
    pending_versions: pendingVersions.rows,
    safety_baselines: IMMUTABLE_SAFETY_BASELINES,
    recent_verifications: auditRuns.rows,
  };
}

export async function getGovernedConfigKeyDetail(db: DB, actor: Actor, key: string) {
  role(actor, "super_admin");
  const def = assertValidGovernedKey(key);
  const liveRow = await db.query<{ value: unknown; updated_at: Date }>(`SELECT value, updated_at FROM app_config WHERE key = $1`, [key]);
  const versions = await db.query(
    `SELECT v.*, au.display_name AS authored_by_name, ap.display_name AS approved_by_name
     FROM app_config_versions v
     LEFT JOIN users au ON au.id = v.authored_by
     LEFT JOIN users ap ON ap.id = v.approved_by
     WHERE v.config_key = $1
     ORDER BY v.version DESC
     LIMIT 50`,
    [key],
  );
  const cacheGen = await getCurrentCacheGeneration(db);
  const live = liveRow.rows[0];
  return {
    key: def.key,
    domain_id: def.domain_id,
    name_zh: def.name_zh,
    name_en: def.name_en,
    requires_sod: def.requires_sod,
    default_value: def.default_value,
    live_value: live ? live.value : def.default_value,
    updated_at: live?.updated_at?.toISOString() ?? null,
    cache_generation: cacheGen,
    real_consumers: def.real_consumers,
    versions: versions.rows,
  };
}

const saveConfigInputSchema = z.object({
  value: z.unknown(),
  change_reason: z.string().trim().min(2).max(600),
  mode: z.enum(["draft", "publish"]).optional(),
  expected_updated_at: z.string().nullable().optional(),
});

export async function saveGovernedConfigKey(
  db: DB,
  actor: Actor,
  key: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const def = assertValidGovernedKey(key);
  const input = saveConfigInputSchema.parse(rawInput ?? {});
  const valueParse = def.schema.safeParse(input.value);
  guard(valueParse.success, "VALIDATION_FAILED", valueParse.success ? "" : valueParse.error.issues.map((i) => i.message).join("; "), 422);
  const validatedValue = valueParse.data;

  await lock(db, `cfg:${key}`);
  const liveRow = (await db.query<{ value: unknown; updated_at: Date }>(`SELECT value, updated_at FROM app_config WHERE key = $1`, [key])).rows[0];
  const currentUpdatedAt = liveRow?.updated_at?.toISOString() ?? null;
  if (input.expected_updated_at !== undefined) {
    guard(currentUpdatedAt === input.expected_updated_at, "VERSION_CONFLICT", "Configuration changed concurrently; reload before saving.", 409);
  }
  const previousValue = liveRow ? liveRow.value : def.default_value;

  const maxVer =
    (await db.query<{ m: number }>(`SELECT COALESCE(MAX(version), 0)::int AS m FROM app_config_versions WHERE config_key = $1`, [key])).rows[0]?.m ?? 0;
  const nextVer = maxVer + 1;

  if (def.requires_sod || input.mode === "draft") {
    const verRow = await one(
      db,
      `INSERT INTO app_config_versions (
         id, config_key, domain_id, version, status, value_json, previous_value_json,
         change_reason, requires_sod, authored_by, cache_generation
       ) VALUES ($1, $2, $3, $4, 'pending_approval', $5::jsonb, $6::jsonb, $7, $8, $9, $10)
       RETURNING *`,
      [
        uuid(),
        key,
        def.domain_id,
        nextVer,
        JSON.stringify(validatedValue),
        JSON.stringify(previousValue),
        input.change_reason,
        def.requires_sod,
        actor.id,
        await getCurrentCacheGeneration(db),
      ],
    );
    await audit(db, actor, "draft_governed_config", "app_config_versions", String((verRow as { id: string }).id), {
      config_key: key,
      version: nextVer,
      requires_sod: def.requires_sod,
    });
    return { published_immediately: false, version: verRow, current_value: previousValue, updated_at: currentUpdatedAt };
  }

  const nextGen = await bumpCacheGeneration(db);
  await db.query(
    `UPDATE app_config_versions SET status = 'superseded' WHERE config_key = $1 AND status = 'published'`,
    [key],
  );
  const verRow = await one(
    db,
    `INSERT INTO app_config_versions (
       id, config_key, domain_id, version, status, value_json, previous_value_json,
       change_reason, requires_sod, authored_by, published_by, published_at, cache_generation
     ) VALUES ($1, $2, $3, $4, 'published', $5::jsonb, $6::jsonb, $7, false, $8, $8, now(), $9)
     RETURNING *`,
    [
      uuid(),
      key,
      def.domain_id,
      nextVer,
      JSON.stringify(validatedValue),
      JSON.stringify(previousValue),
      input.change_reason,
      actor.id,
      nextGen,
    ],
  );
  const updatedLive = await one<{ value: unknown; updated_at: Date }>(
    db,
    `INSERT INTO app_config (key, value, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, clock_timestamp())
     ON CONFLICT (key) DO UPDATE
     SET value = excluded.value,
         updated_by = excluded.updated_by,
         updated_at = GREATEST(excluded.updated_at, app_config.updated_at + interval '1 millisecond')
     RETURNING value, updated_at`,
    [key, JSON.stringify(validatedValue), actor.id],
  );
  await audit(db, actor, "publish_governed_config", "app_config", null, {
    config_key: key,
    version: nextVer,
    cache_generation: nextGen,
  });
  return {
    published_immediately: true,
    version: verRow,
    current_value: updatedLive.value,
    updated_at: updatedLive.updated_at.toISOString(),
    cache_generation: nextGen,
  };
}

export async function approvePublishConfigVersion(
  db: DB,
  actor: Actor,
  key: string,
  versionId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const def = assertValidGovernedKey(key);
  const input = z.object({ note: z.string().trim().max(500).optional() }).parse(rawInput ?? {});
  await lock(db, `cfg:${key}`);

  const target = (
    await db.query<{
      id: string;
      config_key: string;
      version: number;
      status: string;
      value_json: unknown;
      requires_sod: boolean;
      authored_by: string;
    }>(
      `SELECT id, config_key, version, status, value_json, requires_sod, authored_by
       FROM app_config_versions WHERE id = $1 AND config_key = $2 FOR UPDATE`,
      [versionId, key],
    )
  ).rows[0];
  guard(target, "CONFIG_VERSION_NOT_FOUND", "Configuration version not found.", 404);
  guard(
    target.status === "draft" || target.status === "pending_approval",
    "VERSION_CONFLICT",
    "Only draft or pending_approval configuration versions can be published.",
    409,
  );
  if (target.requires_sod || def.requires_sod) {
    guard(
      target.authored_by !== actor.id,
      "CONFIG_SOD_REQUIRED",
      "Sensitive configuration changes require approval by a different super_admin.",
      403,
    );
  }
  const valueParse = def.schema.safeParse(target.value_json);
  guard(valueParse.success, "VALIDATION_FAILED", "Stored configuration draft value failed validation.", 422);

  const nextGen = await bumpCacheGeneration(db);
  await db.query(
    `UPDATE app_config_versions SET status = 'superseded' WHERE config_key = $1 AND status = 'published'`,
    [key],
  );
  const publishedVer = await one(
    db,
    `UPDATE app_config_versions
     SET status = 'published',
         approved_by = $2,
         approved_at = now(),
         published_by = $2,
         published_at = now(),
         cache_generation = $3
     WHERE id = $1
     RETURNING *`,
    [target.id, actor.id, nextGen],
  );
  const updatedLive = await one<{ value: unknown; updated_at: Date }>(
    db,
    `INSERT INTO app_config (key, value, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, clock_timestamp())
     ON CONFLICT (key) DO UPDATE
     SET value = excluded.value,
         updated_by = excluded.updated_by,
         updated_at = GREATEST(excluded.updated_at, app_config.updated_at + interval '1 millisecond')
     RETURNING value, updated_at`,
    [key, JSON.stringify(valueParse.data), actor.id],
  );
  await audit(db, actor, "approve_publish_governed_config", "app_config_versions", target.id, {
    config_key: key,
    version: target.version,
    cache_generation: nextGen,
    note: input.note ?? null,
  });
  return {
    version: publishedVer,
    current_value: updatedLive.value,
    updated_at: updatedLive.updated_at.toISOString(),
    cache_generation: nextGen,
  };
}

export async function rollbackGovernedConfigKey(
  db: DB,
  actor: Actor,
  key: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const def = assertValidGovernedKey(key);
  const input = z.object({
    target_version_id: z.string().uuid(),
    reason: z.string().trim().min(2).max(600),
  }).parse(rawInput ?? {});
  await lock(db, `cfg:${key}`);

  const target = (
    await db.query<{ id: string; version: number; status: string; value_json: unknown }>(
      `SELECT id, version, status, value_json FROM app_config_versions
       WHERE id = $1 AND config_key = $2 AND status IN ('published', 'superseded')`,
      [input.target_version_id, key],
    )
  ).rows[0];
  guard(target, "CONFIG_VERSION_NOT_FOUND", "Target historical configuration version not found.", 404);
  const valueParse = def.schema.safeParse(target.value_json);
  guard(valueParse.success, "VALIDATION_FAILED", "Historical configuration value cannot be restored.", 422);

  const liveRow = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = $1`, [key])).rows[0];
  const currentValue = liveRow ? liveRow.value : def.default_value;
  const maxVer =
    (await db.query<{ m: number }>(`SELECT COALESCE(MAX(version), 0)::int AS m FROM app_config_versions WHERE config_key = $1`, [key])).rows[0]?.m ?? 0;
  const nextVer = maxVer + 1;

  // Sensitive SoD keys NEVER self-approve rollback in one request; a second super_admin must approve via approvePublishConfigVersion.
  if (def.requires_sod) {
    const pendingRow = await one(
      db,
      `INSERT INTO app_config_versions (
         id, config_key, domain_id, version, status, value_json, previous_value_json,
         change_reason, requires_sod, authored_by, rolled_back_from_version_id, cache_generation
       ) VALUES ($1, $2, $3, $4, 'pending_approval', $5::jsonb, $6::jsonb, $7, true, $8, $9, $10)
       RETURNING *`,
      [
        uuid(),
        key,
        def.domain_id,
        nextVer,
        JSON.stringify(valueParse.data),
        JSON.stringify(currentValue),
        input.reason,
        actor.id,
        target.id,
        await getCurrentCacheGeneration(db),
      ],
    );
    await audit(db, actor, "propose_rollback_governed_config", "app_config_versions", String((pendingRow as { id: string }).id), {
      config_key: key,
      target_version_id: target.id,
      next_version: nextVer,
    });
    return { published_immediately: false, version: pendingRow, current_value: currentValue };
  }

  const effectiveApprover: string | null = null;

  const nextGen = await bumpCacheGeneration(db);
  await db.query(
    `UPDATE app_config_versions SET status = 'superseded' WHERE config_key = $1 AND status = 'published'`,
    [key],
  );
  const newVer = await one(
    db,
    `INSERT INTO app_config_versions (
       id, config_key, domain_id, version, status, value_json, previous_value_json,
       change_reason, requires_sod, authored_by, approved_by, approved_at, published_by, published_at,
       rolled_back_from_version_id, cache_generation
     ) VALUES ($1, $2, $3, $4, 'published', $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $9, now(), $12, $13)
     RETURNING *`,
    [
      uuid(),
      key,
      def.domain_id,
      nextVer,
      JSON.stringify(valueParse.data),
      JSON.stringify(currentValue),
      input.reason,
      def.requires_sod,
      actor.id,
      effectiveApprover,
      effectiveApprover ? new Date() : null,
      target.id,
      nextGen,
    ],
  );
  const updatedLive = await one<{ value: unknown; updated_at: Date }>(
    db,
    `INSERT INTO app_config (key, value, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, clock_timestamp())
     ON CONFLICT (key) DO UPDATE
     SET value = excluded.value,
         updated_by = excluded.updated_by,
         updated_at = GREATEST(excluded.updated_at, app_config.updated_at + interval '1 millisecond')
     RETURNING value, updated_at`,
    [key, JSON.stringify(valueParse.data), actor.id],
  );
  await audit(db, actor, "rollback_governed_config", "app_config", null, {
    config_key: key,
    rolled_back_to_version: target.version,
    new_version: nextVer,
    cache_generation: nextGen,
  });
  return {
    published_immediately: true,
    version: newVer,
    current_value: updatedLive.value,
    updated_at: updatedLive.updated_at.toISOString(),
    cache_generation: nextGen,
  };
}

export async function runGlobalConfigConsistencyVerification(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const probes = await probeAllDomains(db);
  const appRows = await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM app_config`);
  const cacheGen = await getCurrentCacheGeneration(db);

  let secretLeakDetected = false;
  for (const r of appRows.rows) {
    if (isForbiddenSafetyOrSecretKey(r.key)) {
      secretLeakDetected = true;
    }
  }

  let configured = 0;
  let draftOnly = 0;
  let driftOrIncomplete = 0;
  for (const p of probes) {
    if (!p.consistent) {
      driftOrIncomplete += 1;
    } else if (p.live_status === "configured") {
      configured += 1;
    } else if (p.live_status === "draft_only") {
      draftOnly += 1;
    } else {
      driftOrIncomplete += 1;
    }
  }

  const anyDrift = secretLeakDetected || probes.some((p) => !p.consistent);
  const overallStatus = anyDrift
    ? "drift_detected"
    : configured === probes.length
      ? "verified_consistent"
      : "incomplete_setup";

  const runCode = `CFG-${Date.now().toString(36).toUpperCase()}-${uuid().slice(0, 6).toUpperCase()}`;
  const row = await one(
    db,
    `INSERT INTO config_consistency_audit_runs (
       id, run_code, triggered_by, total_domains, domains_configured, domains_draft_only,
       domains_drift_or_incomplete, overall_status, domain_results, cache_generation
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
     RETURNING *`,
    [
      uuid(),
      runCode,
      actor.id,
      probes.length,
      configured,
      draftOnly,
      driftOrIncomplete,
      overallStatus,
      JSON.stringify(probes),
      cacheGen,
    ],
  );
  await audit(db, actor, "verify_global_config_consistency", "config_consistency_audit_runs", String((row as { id: string }).id), {
    run_code: runCode,
    overall_status: overallStatus,
    configured,
    draft_only: draftOnly,
    drift_or_incomplete: driftOrIncomplete,
  });
  return { run: row, domain_results: probes, secret_leak_detected: secretLeakDetected };
}

export async function exportSanitizedConfigInventory(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const inv = await getGlobalConfigInventory(db, actor);
  return {
    exported_at: new Date().toISOString(),
    cache_generation: inv.cache_generation,
    total_domains: inv.total_domains,
    redaction_notice: "All provider API keys, webhook secrets, encryption ciphertexts, OAuth client secrets, and database credentials are strictly excluded.",
    excluded_secret_tables: ["integration_secrets", "ai_provider_secrets", "storage_instance_secrets", "whatsapp_channel_config.tokens"],
    safety_baselines: inv.safety_baselines,
    governed_values: inv.governed_keys.map((k) => ({
      key: k.key,
      domain_id: k.domain_id,
      value: k.live_value,
      requires_sod: k.requires_sod,
      updated_at: k.updated_at,
    })),
    domains: inv.domains.map((d) => ({
      domain_id: d.domain_id,
      name_zh: d.name_zh,
      name_en: d.name_en,
      owner_task: d.owner_task,
      admin_route: d.admin_route,
      live_status: d.live_status,
      consistent: d.consistent,
      contains_secrets: d.contains_secrets,
      fields: d.fields,
    })),
  };
}
