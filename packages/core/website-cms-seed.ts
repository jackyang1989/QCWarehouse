import type { DB } from "../db";
import { BRAND_NAME } from "./brand";
import { uuid } from "./common";

export type CmsStructuredBlock = {
  block_id: string;
  block_type: "hero" | "section_intro" | "feature_list" | "callout" | "media_showcase" | "faq_item" | "cta_banner";
  enabled: boolean;
  sort_order: number;
  eyebrow_zh?: string | null;
  eyebrow_en?: string | null;
  heading_zh: string;
  heading_en: string;
  body_zh: string;
  body_en: string;
  bullets_zh?: string[];
  bullets_en?: string[];
  cta_label_zh?: string | null;
  cta_label_en?: string | null;
  cta_href?: string | null;
  secondary_cta_label_zh?: string | null;
  secondary_cta_label_en?: string | null;
  secondary_cta_href?: string | null;
  media_asset_key?: string | null;
};

export type CmsStructuredRefs = {
  pricing_book_code?: string | null;
  service_type?: "inspection" | "compare" | "reference_match" | null;
  legal_doc_types?: Array<"terms" | "privacy" | "restricted_items" | "report_notice">;
  include_contact_config?: boolean;
  include_category_catalog?: boolean;
  sample_report_demo_notice?: boolean;
};

type SeedMediaDef = {
  asset_key: string;
  public_url: string;
  mime_type: "image/webp" | "image/png";
  width_px: number;
  height_px: number;
  alt_zh: string;
  alt_en: string;
  usage_scope: "marketing" | "sample_report" | "brand" | "og_image";
  license_status: "owned" | "synthetic_demo";
  demonstration_badge: boolean;
  source_origin: string;
};

const SEED_MEDIA: SeedMediaDef[] = [
  {
    asset_key: "home_inspection_studio",
    public_url: "/marketing/home-inspection-studio.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "QC Warehouse 中国独立质检工作室工作台与平铺测量照明环境",
    alt_en: "QC Warehouse independent inspection studio bench in China with calibrated flat-lay lighting",
    usage_scope: "marketing",
    license_status: "owned",
    demonstration_badge: false,
    source_origin: "qcw_brand_photography",
  },
  {
    asset_key: "brand_inspection_hero",
    public_url: "/brand/inspection-hero.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "QC Warehouse 商品到仓质检服务目录封面",
    alt_en: "QC Warehouse China product inspection catalog cover",
    usage_scope: "og_image",
    license_status: "owned",
    demonstration_badge: false,
    source_origin: "qcw_brand_photography",
  },
  {
    asset_key: "brand_wordmark",
    public_url: "/brand/qc-warehouse-wordmark.png",
    mime_type: "image/png",
    width_px: 800,
    height_px: 200,
    alt_zh: "QC Warehouse 官方品牌字标",
    alt_en: "QC Warehouse official brand wordmark",
    usage_scope: "brand",
    license_status: "owned",
    demonstration_badge: false,
    source_origin: "qcw_official_brand",
  },
  {
    asset_key: "service_item_inspection",
    public_url: "/marketing/service-item-inspection.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "单件与中小批量逐件实物检验与尺寸核查",
    alt_en: "Individual sample and small-batch piece-by-piece garment inspection",
    usage_scope: "marketing",
    license_status: "owned",
    demonstration_badge: false,
    source_origin: "qcw_brand_photography",
  },
  {
    asset_key: "service_three_samples",
    public_url: "/marketing/service-three-samples.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "2–3 家供应商样品同框横向对比实拍",
    alt_en: "Side-by-side comparison of 2 to 3 supplier samples under identical lighting",
    usage_scope: "marketing",
    license_status: "owned",
    demonstration_badge: false,
    source_origin: "qcw_brand_photography",
  },
  {
    asset_key: "service_golden_matching",
    public_url: "/marketing/service-golden-matching.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "确认样封存与大货复购逐项比对服务",
    alt_en: "Approved Golden Sample archive matching against incoming restock units",
    usage_scope: "marketing",
    license_status: "owned",
    demonstration_badge: false,
    source_origin: "qcw_brand_photography",
  },
  {
    asset_key: "workflow_create_order_ui",
    public_url: "/marketing/workflow-create-order-ui.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "演示界面：客户三步创建质检委托单流程示意图",
    alt_en: "Illustrative workflow UI showing how buyers create a 3-step inspection order",
    usage_scope: "marketing",
    license_status: "synthetic_demo",
    demonstration_badge: true,
    source_origin: "synthetic_demonstration_asset",
  },
  {
    asset_key: "report_sample_chest",
    public_url: "/marketing/report-sample-a-chest-measure.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "Demonstration 样例照片：胸围 1/2 平铺米制软尺实测",
    alt_en: "Demonstration sample photo: half-chest flat-lay measurement with metric tape",
    usage_scope: "sample_report",
    license_status: "synthetic_demo",
    demonstration_badge: true,
    source_origin: "synthetic_demonstration_sample",
  },
  {
    asset_key: "report_sample_defect",
    public_url: "/marketing/report-sample-b-seam-defect.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "Demonstration 样例照片：成衣车缝瑕疵特写与坐标框定位",
    alt_en: "Demonstration sample photo: garment seam defect close-up with bounding box",
    usage_scope: "sample_report",
    license_status: "synthetic_demo",
    demonstration_badge: true,
    source_origin: "synthetic_demonstration_sample",
  },
  {
    asset_key: "report_three_samples",
    public_url: "/marketing/report-three-samples-comparison.webp",
    mime_type: "image/webp",
    width_px: 1200,
    height_px: 675,
    alt_zh: "Demonstration 样例照片：三家供应商同框尺码与克重对比视图",
    alt_en: "Demonstration sample photo: three candidate supplier samples side-by-side comparison",
    usage_scope: "sample_report",
    license_status: "synthetic_demo",
    demonstration_badge: true,
    source_origin: "synthetic_demonstration_sample",
  },
];

type SeedPageDef = {
  slug: string;
  page_kind: "home" | "catalog" | "service" | "categories" | "workflow" | "pricing" | "report_guide" | "faq" | "contact" | "legal";
  nav_group: "header" | "footer_services" | "footer_company" | "footer_legal" | "none";
  nav_order: number;
  nav_label_zh: string;
  nav_label_en: string;
  seo_title_zh: string;
  seo_title_en: string;
  seo_description_zh: string;
  seo_description_en: string;
  og_media_key: string | null;
  structured_refs: CmsStructuredRefs;
  blocks: CmsStructuredBlock[];
};

const SEED_PAGES: SeedPageDef[] = [
  {
    slug: "/",
    page_kind: "home",
    nav_group: "header",
    nav_order: 10,
    nav_label_zh: "首页",
    nav_label_en: "Home",
    seo_title_zh: `中国独立商品到仓实物检验与对比中心 | ${BRAND_NAME}`,
    seo_title_en: `Independent Product Inspection in China | ${BRAND_NAME}`,
    seo_description_zh:
      "在支付高额国际运费之前，掌握实际到仓货品、实测尺寸与瑕疵证据。提供中国独立收货查验、单件与中小批量全检、2–3 家供应商样品横向对比及确认样比对服务。",
    seo_description_en:
      "Know what arrived, what was checked, and what to do next — before paying for international shipping. Individual sample & small-batch inspection, 2–3 supplier sample comparison, and Golden Sample matching in China.",
    og_media_key: "home_inspection_studio",
    structured_refs: { pricing_book_code: "apparel_modular_usd", include_contact_config: true, include_category_catalog: true },
    blocks: [
      {
        block_id: "home_hero",
        block_type: "hero",
        enabled: true,
        sort_order: 10,
        eyebrow_zh: "中国独立第三方收货检验中心",
        eyebrow_en: "Independent China Receiving & Inspection",
        heading_zh: "在货物发往海外之前，真实看清每一件到仓实物",
        heading_en: "Verify what actually arrived in China before you pay for international freight",
        body_zh: "您直接向 1688、淘宝或中国工厂采购并寄往您的专属收件码。我们按件建档、实测尺寸、高清留证，并支持检后逐件退回卖家、仓内保管或发往集运仓。",
        body_en: "Buy directly from Chinese suppliers and ship to your dedicated receiving code. We verify physical items piece by piece with metric tape photos, documented defects, and per-item post-QC routing.",
        cta_label_zh: "进入实时费用试算",
        cta_label_en: "Open Live Fee Estimator",
        cta_href: "/pricing",
        secondary_cta_label_zh: "查看服务目录",
        secondary_cta_label_en: "Browse Services",
        secondary_cta_href: "/catalog",
        media_asset_key: "home_inspection_studio",
      },
      {
        block_id: "home_service_pillars",
        block_type: "feature_list",
        enabled: true,
        sort_order: 20,
        eyebrow_zh: "三大核心服务",
        eyebrow_en: "Three Core Services",
        heading_zh: "标准定价内核实时同步，无虚报低价或隐藏费用",
        heading_en: "Transparent structured inspection powered by live approved pricing rules",
        body_zh: "所有公开展示的起价与试算结果直接引用后台当前批准生效的版本化价格目录，不手工伪造折扣或虚构时效承诺。",
        body_en: "All displayed starting rates and estimator calculations reference our live approved pricing book rather than static marketing overrides.",
        bullets_zh: [
          "实物商品质检（1–100+ 件逐件编号建档）",
          "供应商样品横向对比（2–3 件同光源同台对比）",
          "确认样留存与大货复购比对（Golden Sample Matching）",
        ],
        bullets_en: [
          "Product Inspection (1–100+ items with unique traceable IDs)",
          "Sample Comparison (2–3 candidate suppliers evaluated side by side)",
          "Golden Sample Matching (sealed physical reference benchmark in China)",
        ],
        cta_label_zh: "查看样板报告示例",
        cta_label_en: "Inspect Sample Report",
        cta_href: "/report-guide",
      },
    ],
  },
  {
    slug: "/catalog",
    page_kind: "catalog",
    nav_group: "header",
    nav_order: 20,
    nav_label_zh: "服务目录",
    nav_label_en: "Services",
    seo_title_zh: "中国质检服务目录 — 单件查验、中小批量全检与样品对比",
    seo_title_en: "Inspection Services in China — Individual Sample, Small-Batch & Comparison",
    seo_description_zh: `浏览 ${BRAND_NAME} 中国收货质检中心核心服务：单件及中小批量实物检验（1–100+ 件）、2–3 件供应商样品横向对比及确认样比对。`,
    seo_description_en: `Compare ${BRAND_NAME} services in China: individual sample & small-batch Product Inspection, side-by-side Sample Comparison, and Golden Sample Matching.`,
    og_media_key: "brand_inspection_hero",
    structured_refs: { pricing_book_code: "apparel_modular_usd", include_category_catalog: true },
    blocks: [
      {
        block_id: "catalog_intro",
        block_type: "section_intro",
        enabled: true,
        sort_order: 10,
        heading_zh: "按实际委托模式与商品品类选择服务",
        heading_en: "Choose the inspection workflow built for your sourcing stage",
        body_zh: "服务目录严格依据后台已发布并具备可执行能力的品类与模板自动同步展示，不展示未开放或无可用模板的服务。",
        body_en: "Our public catalog reflects only published, operational categories and inspection templates.",
        cta_label_zh: "试算服务费用",
        cta_label_en: "Estimate Fees",
        cta_href: "/pricing",
        media_asset_key: "brand_inspection_hero",
      },
    ],
  },
  {
    slug: "/services/inspection",
    page_kind: "service",
    nav_group: "footer_services",
    nav_order: 10,
    nav_label_zh: "实物商品质检",
    nav_label_en: "Product Inspection",
    seo_title_zh: "中国实物商品质检 — 单件打样复核与中小批量逐件检验",
    seo_title_en: "Product Inspection in China — Individual Sample & Small-Batch Inspection",
    seo_description_zh: "在中国独立收货仓进行逐件实物查验。每件商品均获唯一追踪编号，配备带比例尺平铺实测、工艺细节拍摄、坐标瑕疵标注与检后逐件分流处置。",
    seo_description_en: "Individual physical product inspection at our China receiving center. Every item gets a unique traceable ID, flat-lay measurements with tape photos, workmanship checks, and per-item routing.",
    og_media_key: "service_item_inspection",
    structured_refs: { pricing_book_code: "apparel_modular_usd", service_type: "inspection", include_category_catalog: true },
    blocks: [
      {
        block_id: "service_inspection_hero",
        block_type: "hero",
        enabled: true,
        sort_order: 10,
        heading_zh: "实物商品质检（1–100+ 件逐件实检）",
        heading_en: "Product Inspection — Individual Sample & Small-Batch QC",
        body_zh: "逐件拆包查验、独立赋码，按订单选择的基础检查与加购模块逐项拍摄输出。",
        body_en: "Piece-by-piece unboxing, unique item tagging, calibrated measurements, and modular inspections matched to your order.",
        cta_label_zh: "立即试算质检费",
        cta_label_en: "Estimate Inspection Fee",
        cta_href: "/pricing",
        media_asset_key: "service_item_inspection",
      },
    ],
  },
  {
    slug: "/services/compare",
    page_kind: "service",
    nav_group: "footer_services",
    nav_order: 20,
    nav_label_zh: "样品横向对比",
    nav_label_en: "Sample Comparison",
    seo_title_zh: "中国供应商样品横向对比服务（2–3 件同台实拍比对）",
    seo_title_en: "Supplier Sample Comparison Service in China (2–3 Samples)",
    seo_description_zh: "在同等光源与统一测量基准下，将 2–3 家候选供应商样品同框对比，清晰呈现克重、尺度偏差、走线工艺与辅料差异。",
    seo_description_en: "Compare 2 or 3 candidate supplier samples side by side under identical lighting and measurement methods in China before committing to inventory.",
    og_media_key: "service_three_samples",
    structured_refs: { pricing_book_code: "apparel_modular_usd", service_type: "compare" },
    blocks: [
      {
        block_id: "service_compare_hero",
        block_type: "hero",
        enabled: true,
        sort_order: 10,
        heading_zh: "2–3 家供应商样品同台横向对比",
        heading_en: "Compare 2–3 Supplier Samples Side by Side",
        body_zh: "同组比对组费与逐件检查模块按统一价格规则清晰计价，绝不重复收取基础摄影费。",
        body_en: "Transparent group comparison fee plus selected modular checks without duplicate photography surcharges.",
        cta_label_zh: "试算对比费用",
        cta_label_en: "Estimate Comparison",
        cta_href: "/pricing",
        media_asset_key: "service_three_samples",
      },
    ],
  },
  {
    slug: "/services/reference",
    page_kind: "service",
    nav_group: "footer_services",
    nav_order: 30,
    nav_label_zh: "确认样比对",
    nav_label_en: "Golden Sample Matching",
    seo_title_zh: "确认样留存与大货复购比对服务（Golden Sample Matching）",
    seo_title_en: "Golden Sample & Reference Matching Service in China",
    seo_description_zh: "将经您确认的标杆确认样封存于中国专属样品库，后续每次新打样或补货来料均直接对照确认样逐项复核尺寸、色差与克重偏差。",
    seo_description_en: "Retain your approved Golden Sample in secure reference sample storage in China and inspect new supplier samples or restock units directly against your physical benchmark.",
    og_media_key: "service_golden_matching",
    structured_refs: { pricing_book_code: "apparel_modular_usd", service_type: "reference_match" },
    blocks: [
      {
        block_id: "service_reference_hero",
        block_type: "hero",
        enabled: true,
        sort_order: 10,
        heading_zh: "确认样留存与复购对照检验",
        heading_en: "Golden Sample Archive & Restock Matching",
        body_zh: "仅支持对照已审核通过且仍在有效留存期内的确认样执行比对，保障每次复购基准真实一致。",
        body_en: "Incoming lots are matched only against active, verified Golden Sample benchmarks sealed in your organization vault.",
        cta_label_zh: "查看对比计价规则",
        cta_label_en: "View Matching Rates",
        cta_href: "/pricing",
        media_asset_key: "service_golden_matching",
      },
    ],
  },
  {
    slug: "/categories",
    page_kind: "categories",
    nav_group: "header",
    nav_order: 30,
    nav_label_zh: "支持类目",
    nav_label_en: "Categories",
    seo_title_zh: "支持检验类目 — 服装类目现已全面开放",
    seo_title_en: "Supported Product Categories — Apparel Inspection Live Today",
    seo_description_zh: `查看 ${BRAND_NAME} 当前在华正式支持检验的商品类目：已批准上衣针织、裤装打底裤、运动内衣健身服模板，以及规划开放与禁限寄品类策略。`,
    seo_description_en: `See what products ${BRAND_NAME} inspects today in China: approved templates for Tops & Knitwear, Leggings & Bottoms, Sports Bras & Activewear, plus planned and restricted category policies.`,
    og_media_key: "brand_inspection_hero",
    structured_refs: { include_category_catalog: true },
    blocks: [
      {
        block_id: "categories_intro",
        block_type: "section_intro",
        enabled: true,
        sort_order: 10,
        heading_zh: "服装全品类正式开放，其余品类须经完整模板与能力审核",
        heading_en: "Apparel Inspection Live Today — Additional Categories Strictly Gated",
        body_zh: "未批准或仅用于影子测试的品类不会进入线上自助下单或可售目录。",
        body_en: "Only approved categories with verified templates and operational capacity appear as live self-serve options.",
        cta_label_zh: "咨询定制品类可行性",
        cta_label_en: "Inquire About Custom Categories",
        cta_href: "/contact",
      },
    ],
  },
  {
    slug: "/how-it-works",
    page_kind: "workflow",
    nav_group: "header",
    nav_order: 40,
    nav_label_zh: "服务流程",
    nav_label_en: "How It Works",
    seo_title_zh: "服务流程 — 国内收货建档、逐件质检与检后分流发运",
    seo_title_en: "How It Works — China Receiving, Item Inspection & Post-QC Routing",
    seo_description_zh: "从供应商国内快递寄仓、实物核验赋码、独立摄影实测、QA 审核出报告，到逐件退回卖家、转入保管或发往集运仓的五步透明监管链路。",
    seo_description_en: "Step-by-step chain of custody from your Chinese supplier shipment to parcel check-in, piece-by-piece inspection, reviewed inspection report, and return, storage, or freight-forwarder dispatch.",
    og_media_key: "workflow_create_order_ui",
    structured_refs: { include_contact_config: true },
    blocks: [
      {
        block_id: "workflow_intro",
        block_type: "section_intro",
        enabled: true,
        sort_order: 10,
        heading_zh: "注册领码 → 寄往中国仓 → 逐件检验 → 报告复核 → 逐件处置",
        heading_en: "Get Receiving Code → Ship to China Hub → Inspect Item by Item → Review Report → Route Each Unit",
        body_zh: "包裹入仓按卖家运单与个人收件码核验归属，未核验归属的包裹绝不对其他客户开放。",
        body_en: "Parcels are matched via your permanent receiving code and supplier waybills; unverified parcels remain quarantined until ownership is confirmed.",
        cta_label_zh: "免费试算服务费用",
        cta_label_en: "Open Estimator",
        cta_href: "/pricing",
        media_asset_key: "workflow_create_order_ui",
      },
    ],
  },
  {
    slug: "/pricing",
    page_kind: "pricing",
    nav_group: "header",
    nav_order: 50,
    nav_label_zh: "价格与试算",
    nav_label_en: "Pricing",
    seo_title_zh: "公开透明质检收费标准与费用试算器",
    seo_title_en: "Transparent Product Inspection Pricing & Fee Estimator",
    seo_description_zh: "实时查看按件质检、样品横向对比与确认样比对的美元报价表；试算当前质检费并了解检后国内退件或转寄运费的分段计费规则。",
    seo_description_en: "View live per-item inspection, sample comparison, and Golden Sample matching rates in USD. Estimate your exact inspection fee and understand post-inspection domestic shipping and storage charges.",
    og_media_key: "home_inspection_studio",
    structured_refs: { pricing_book_code: "apparel_modular_usd", include_category_catalog: true },
    blocks: [
      {
        block_id: "pricing_policy_banner",
        block_type: "callout",
        enabled: true,
        sort_order: 10,
        heading_zh: "统一价格内核实时计算 · 不含任何后台内部成本参数",
        heading_en: "Calculated via our live server-side pricing engine",
        body_zh: "所有单价与模块依赖规则均直接读取当前批准生效的价格目录版本。免登录试算草稿不写入正式订单或付款记录。",
        body_en: "Rates and module dependencies are pulled directly from the active approved pricing book. Anonymous estimator drafts never create orders or payment charges.",
        cta_label_zh: "超出线上数量？提交人工报价咨询",
        cta_label_en: "Need a Custom Volume Quote?",
        cta_href: "/contact",
      },
    ],
  },
  {
    slug: "/report-guide",
    page_kind: "report_guide",
    nav_group: "header",
    nav_order: 60,
    nav_label_zh: "报告示例",
    nav_label_en: "Sample Report",
    seo_title_zh: "质检报告示例 — 尺寸实测、原图存证与瑕疵坐标标注",
    seo_title_en: "Sample Inspection Report — Measurements, Photos & Documented Findings",
    seo_description_zh: `查看交互式 ${BRAND_NAME} 审核版质检报告示例：包含米制尺带原图、双人复测记录、瑕疵坐标框、横向对比表及明确服务边界声明。`,
    seo_description_en: `Explore an interactive demonstration ${BRAND_NAME} reviewed inspection report featuring metric tape photos, re-measurement logs, UI defect bounding boxes, side-by-side sample comparison, and scope boundaries.`,
    og_media_key: "report_sample_chest",
    structured_refs: { sample_report_demo_notice: true },
    blocks: [
      {
        block_id: "report_demo_notice",
        block_type: "callout",
        enabled: true,
        sort_order: 10,
        eyebrow_zh: "Demonstration · 演示样例声明",
        eyebrow_en: "Demonstration Sample Notice",
        heading_zh: "完整展示正式报告结构，所有样例编号与照片均明确标注为演示/脱敏数据",
        heading_en: "Structured like our live reviewed inspection reports with clear Demonstration labeling",
        body_zh: "本页展示的所有样品编号、供应商名称、尺码实测值与照片均属于 Demonstration / Illustrative 隔离示例素材，不包含任何真实客户隐私信息。",
        body_en: "Sample codes, supplier names, dimensional values, and sample photos shown on this page are Demonstration / Illustrative fixtures with zero private customer data.",
        media_asset_key: "report_sample_chest",
      },
    ],
  },
  {
    slug: "/faq",
    page_kind: "faq",
    nav_group: "header",
    nav_order: 70,
    nav_label_zh: "常见问题",
    nav_label_en: "FAQ",
    seo_title_zh: "常见问题与买家帮助中心 — 中国实物到仓质检指南",
    seo_title_en: "FAQ & Buyer Help Center — China Product Inspection Questions",
    seo_description_zh: "解答国际买家常见疑问：多供应商包裹合并、30–50 件逐件查验、检验与对比区别、退货给卖家、对接国际货代及查验边界说明。",
    seo_description_en: "Answers for international buyers: multi-supplier parcels, 30–50 item piece-by-piece checks, inspection vs comparison, seller returns, forwarder handoff, turnaround times, and inspection scope boundaries.",
    og_media_key: "home_inspection_studio",
    structured_refs: { include_contact_config: true },
    blocks: [
      {
        block_id: "faq_intro",
        block_type: "section_intro",
        enabled: true,
        sort_order: 10,
        heading_zh: "常见问题与买家帮助中心",
        heading_en: "Frequently Asked Questions & Inspection Scope Guide",
        body_zh: "覆盖供应商直邮入仓、逐件质检与对比区别、检后退货或发集运仓、仓储计费与查验局限说明。",
        body_en: "Detailed answers covering domestic parcel receiving, piece-by-piece QC vs sample comparison, post-QC routing, storage policies, and scope limitations.",
        cta_label_zh: "仍未解答？联系团队",
        cta_label_en: "Still Have Questions? Contact Support",
        cta_href: "/contact",
      },
    ],
  },
  {
    slug: "/contact",
    page_kind: "contact",
    nav_group: "header",
    nav_order: 80,
    nav_label_zh: "联系我们",
    nav_label_en: "Contact",
    seo_title_zh: "联系客服与定制检验需求沟通",
    seo_title_en: "Contact Inspection Support & Request Custom Scope",
    seo_description_zh: `向 ${BRAND_NAME} 团队咨询服装细分品类检验范围、超百件中小批量定制查验或下单前可行性确认。`,
    seo_description_en: `Ask ${BRAND_NAME} about apparel inspection scope, custom small-batch quantities (100+ items), category availability, or pre-order feasibility in China.`,
    og_media_key: "home_inspection_studio",
    structured_refs: { include_contact_config: true },
    blocks: [
      {
        block_id: "contact_intro",
        block_type: "section_intro",
        enabled: true,
        sort_order: 10,
        heading_zh: "售前咨询、超限批量报价与可行性评估",
        heading_en: "Pre-Order Support & Custom Inspection Scope Inquiries",
        body_zh: "非实时在线聊天。工作时间及回复时效以服务端实时发布的公开联系配置为准。",
        body_en: "Asynchronous support tracked by ticket IDs and email. Business hours and response expectations are served from live contact settings.",
        cta_label_zh: "先进行在线费用试算",
        cta_label_en: "Try the Fee Estimator",
        cta_href: "/pricing",
      },
    ],
  },
  {
    slug: "/legal",
    page_kind: "legal",
    nav_group: "footer_legal",
    nav_order: 10,
    nav_label_zh: "政策与条款",
    nav_label_en: "Legal & Policies",
    seo_title_zh: "服务条款、隐私政策与检验范围声明",
    seo_title_en: "Terms, Privacy & Inspection Policies",
    seo_description_zh: `查阅 ${BRAND_NAME} 服务条款、隐私保护政策、禁限寄物品规范及质检报告局限性声明。`,
    seo_description_en: `Review ${BRAND_NAME} Terms of Service, Privacy Policy, Restricted Items Policy, and Inspection Report Limitations.`,
    og_media_key: null,
    structured_refs: { legal_doc_types: ["terms", "privacy", "restricted_items", "report_notice"] },
    blocks: [
      {
        block_id: "legal_index",
        block_type: "policy_notice" as unknown as CmsStructuredBlock["block_type"],
        enabled: true,
        sort_order: 10,
        heading_zh: "版本化条款与合规政策中心",
        heading_en: "Versioned Terms & Compliance Policies",
        body_zh: "正式条款全文、生效版本号与内容直接引用系统已发布法务版本库，历史已接受条款在订单快照中永久保留。",
        body_en: "Authoritative policy text and active version numbers are read from the live legal registry; accepted order snapshots remain immutable.",
      },
    ].map((b) => ({ ...b, block_type: "callout" as const })),
  },
  {
    slug: "/legal/terms",
    page_kind: "legal",
    nav_group: "footer_legal",
    nav_order: 20,
    nav_label_zh: "服务条款",
    nav_label_en: "Terms of Service",
    seo_title_zh: "服务条款",
    seo_title_en: "Terms of Service",
    seo_description_zh: `规范 ${BRAND_NAME} 实物收货、商品检验、在仓保管、国内发运与账单结算的版本化服务条款。`,
    seo_description_en: `Versioned Terms of Service governing ${BRAND_NAME} physical receiving, product inspection, custody, domestic dispatch, and billing.`,
    og_media_key: null,
    structured_refs: { legal_doc_types: ["terms"] },
    blocks: [
      {
        block_id: "legal_terms_intro",
        block_type: "callout",
        enabled: true,
        sort_order: 10,
        heading_zh: "服务条款（实时引用当前有效条款版本）",
        heading_en: "Terms of Service (Linked to Active Legal Version)",
        body_zh: "本页面正文依据系统版本化法务条款实时呈现，更新营销文案不会追溯篡改已签约订单条款。",
        body_en: "This page binds directly to the live versioned Terms of Service. Copy updates never retroactively alter signed order terms.",
      },
    ],
  },
  {
    slug: "/legal/privacy",
    page_kind: "legal",
    nav_group: "footer_legal",
    nav_order: 30,
    nav_label_zh: "隐私政策",
    nav_label_en: "Privacy Policy",
    seo_title_zh: "隐私政策",
    seo_title_en: "Privacy Policy",
    seo_description_zh: `了解 ${BRAND_NAME} 如何收集、保护与留存客户账号资料、供应商寄件轨迹与私有检验影像证据。`,
    seo_description_en: `How ${BRAND_NAME} collects, protects, and retains customer account data, supplier shipping records, and private inspection evidence.`,
    og_media_key: null,
    structured_refs: { legal_doc_types: ["privacy"] },
    blocks: [
      {
        block_id: "legal_privacy_intro",
        block_type: "callout",
        enabled: true,
        sort_order: 10,
        heading_zh: "隐私保护与私有证据隔离声明",
        heading_en: "Privacy Policy & Evidence Isolation",
        body_zh: "客户私有检验原图、供应商信息与个人资料与公开营销媒体完全隔离，绝不向第三方分析发送邮箱、手机号或令牌。",
        body_en: "Customer inspection evidence, supplier records, and contact PII are strictly isolated from public marketing assets and analytics.",
      },
    ],
  },
  {
    slug: "/legal/restricted-items",
    page_kind: "legal",
    nav_group: "footer_legal",
    nav_order: 40,
    nav_label_zh: "禁限寄规范",
    nav_label_en: "Restricted Items",
    seo_title_zh: "禁限寄与禁止收货品类规范",
    seo_title_en: "Restricted & Prohibited Items Policy",
    seo_description_zh: `列明禁止或限制寄往 ${BRAND_NAME} 中国收货中心的危险品、管制物品及未开放品类规定。`,
    seo_description_en: `Items prohibited or restricted from delivery to the ${BRAND_NAME} China receiving center, including hazardous, regulated, and unapproved categories.`,
    og_media_key: null,
    structured_refs: { legal_doc_types: ["restricted_items"] },
    blocks: [
      {
        block_id: "legal_restricted_intro",
        block_type: "callout",
        enabled: true,
        sort_order: 10,
        heading_zh: "禁限寄品类清单与拒收政策",
        heading_en: "Prohibited & Restricted Merchandise Policy",
        body_zh: "危险化学品、电池液体、易燃易爆物及未开放管制类目禁止寄往收货仓，具体适用范围以当前生效条款为准。",
        body_en: "Hazardous materials, regulated goods, and unapproved categories cannot be received or inspected at our China hub.",
      },
    ],
  },
  {
    slug: "/legal/report-notice",
    page_kind: "legal",
    nav_group: "footer_legal",
    nav_order: 50,
    nav_label_zh: "报告边界声明",
    nav_label_en: "Report Notice",
    seo_title_zh: "质检报告适用范围与免责声明",
    seo_title_en: "Inspection Report Scope & Limitations Notice",
    seo_description_zh: `明确 ${BRAND_NAME} 实物检验报告的适用边界：仅代表受托非破坏性外观及尺度查验记录，不替代实验室测试、认证或整厂审计。`,
    seo_description_en: `Important boundaries of ${BRAND_NAME} physical inspection reports: commissioned visual and dimensional observations vs laboratory testing, certification, and bulk factory audits.`,
    og_media_key: null,
    structured_refs: { legal_doc_types: ["report_notice"] },
    blocks: [
      {
        block_id: "legal_report_intro",
        block_type: "callout",
        enabled: true,
        sort_order: 10,
        heading_zh: "检验报告适用边界声明",
        heading_en: "Inspection Report Scope & Limitations Notice",
        body_zh: "检验报告客观记录委托范围内到仓实物的外观工艺与尺码实测情况，不作为合规认证或破坏性实验室检测报告。",
        body_en: "Reports document observed physical workmanship and measurements under your commissioned scope and do not replace laboratory safety certifications.",
      },
    ],
  },
];

export async function ensureWebsiteCmsSeeded(db: Pick<DB, "query">): Promise<{
  seeded_media: number;
  seeded_pages: number;
}> {
  const mediaIds = new Map<string, string>();
  let seededMedia = 0;

  for (const m of SEED_MEDIA) {
    const existing = (
      await db.query<{ id: string }>("select id from public_media_assets where asset_key = $1", [m.asset_key])
    ).rows[0];
    if (existing) {
      mediaIds.set(m.asset_key, existing.id);
      continue;
    }
    const id = uuid();
    await db.query(
      `insert into public_media_assets (
         id, asset_key, public_url, mime_type, width_px, height_px,
         alt_zh, alt_en, usage_scope, license_status, demonstration_badge, source_origin
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (asset_key) do nothing`,
      [
        id,
        m.asset_key,
        m.public_url,
        m.mime_type,
        m.width_px,
        m.height_px,
        m.alt_zh,
        m.alt_en,
        m.usage_scope,
        m.license_status,
        m.demonstration_badge,
        m.source_origin,
      ],
    );
    const resolved = (
      await db.query<{ id: string }>("select id from public_media_assets where asset_key = $1", [m.asset_key])
    ).rows[0];
    if (resolved) mediaIds.set(m.asset_key, resolved.id);
    seededMedia += 1;
  }

  let seededPages = 0;
  for (const p of SEED_PAGES) {
    const existingPage = (
      await db.query<{ id: string; active_version_id: string | null }>(
        "select id, active_version_id from cms_pages where slug = $1",
        [p.slug],
      )
    ).rows[0];
    if (existingPage) continue;

    const pageId = uuid();
    const versionId = uuid();
    const ogId = p.og_media_key ? (mediaIds.get(p.og_media_key) ?? null) : null;
    const snapshot = {
      slug: p.slug,
      page_kind: p.page_kind,
      indexable: true,
      nav_group: p.nav_group,
      nav_order: p.nav_order,
      nav_label_zh: p.nav_label_zh,
      nav_label_en: p.nav_label_en,
      seo_title_zh: p.seo_title_zh,
      seo_title_en: p.seo_title_en,
      seo_description_zh: p.seo_description_zh,
      seo_description_en: p.seo_description_en,
      og_image_asset_id: ogId,
      blocks: p.blocks,
      structured_refs: p.structured_refs,
    };

    const inserted = (
      await db.query<{ id: string }>(
        `insert into cms_pages (
           id, slug, page_kind, status, indexable, nav_group, nav_order,
           nav_label_zh, nav_label_en, seo_title_zh, seo_title_en,
           seo_description_zh, seo_description_en, og_image_asset_id,
           draft_blocks, structured_refs, draft_revision
         ) values (
           $1, $2, $3, 'published', true, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12,
           $13::jsonb, $14::jsonb, 1
         )
         on conflict (slug) do nothing
         returning id`,
        [
          pageId,
          p.slug,
          p.page_kind,
          p.nav_group,
          p.nav_order,
          p.nav_label_zh,
          p.nav_label_en,
          p.seo_title_zh,
          p.seo_title_en,
          p.seo_description_zh,
          p.seo_description_en,
          ogId,
          JSON.stringify(p.blocks),
          JSON.stringify(p.structured_refs),
        ],
      )
    ).rows[0];
    if (!inserted) continue;

    await db.query(
      `insert into cms_page_versions (
         id, page_id, version, state, is_system_seed, snapshot, diff_summary
       ) values ($1, $2, 1, 'PUBLISHED', true, $3::jsonb, '{"seed":true}'::jsonb)`,
      [versionId, pageId, JSON.stringify(snapshot)],
    );

    await db.query("update cms_pages set active_version_id = $2 where id = $1", [pageId, versionId]);
    seededPages += 1;
  }

  return { seeded_media: seededMedia, seeded_pages: seededPages };
}
