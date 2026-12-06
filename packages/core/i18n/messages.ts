import type { EnabledLocale, FixedResourceEntry } from "../locale-contract";

function entry(
  key: string,
  en: string,
  zh: string,
  placeholders: readonly string[] = [],
): FixedResourceEntry {
  return {
    kind: "fixed",
    key,
    placeholders,
    values: {
      "en-US": en,
      "zh-CN": zh,
    },
  };
}

export const FIXED_I18N_RESOURCES: readonly FixedResourceEntry[] = [
  // Public Navigation & Chrome
  entry("nav.public.services", "Services", "服务项目"),
  entry("nav.public.categories", "Categories", "支持类目"),
  entry("nav.public.howItWorks", "How It Works", "质检流程"),
  entry("nav.public.sampleReports", "Sample Reports", "报告示例"),
  entry("nav.public.pricing", "Pricing", "收费标准"),
  entry("nav.public.faq", "FAQ", "常见问题"),
  entry("nav.public.contact", "Contact Support", "联系客服"),
  entry("nav.public.home", "Overview", "官网首页"),

  entry("public.taglineHeader", "INDEPENDENT PRODUCT INSPECTION IN CHINA", "中国独立实物商品质检中心"),
  entry("public.signIn", "Sign In", "登录"),
  entry("public.myWorkspace", "My Workspace", "客户工作台"),
  entry("public.signOut", "Sign Out", "退出登录"),
  entry("public.startInspection", "Start Inspection", "立即下单质检"),
  entry(
    "public.footerLead",
    "Independent product inspection in China, supplier sample comparison, and post-inspection item routing for international e-commerce brands and small-batch buyers.",
    "为中国跨境电商与中小批量采购商提供独立实物到仓质检、供应商样品横向对比及检后逐件处置发运服务。",
  ),
  entry(
    "public.footerBoundary",
    "Service scope: {brand} inspects and photographs physical samples at our China facility before international dispatch. We don't source or sell products, and factory AQL audits or laboratory certifications sit outside our scope.",
    "服务边界：{brand} 仅在中国仓对实际到仓样品与货物进行拆包查验、实测与拍照存证；不从事代采销售，不包含工厂验厂或实验室认证。",
    ["brand"],
  ),
  entry("public.colServices", "Services", "核心服务"),
  entry("public.colProcess", "Process & Evidence", "流程与证据"),
  entry("public.colAccount", "Account & Policies", "账户与条款"),
  entry("public.linkAllPolicies", "All Policies", "全部协议条款"),
  entry("public.linkTerms", "Terms of Service", "服务条款"),
  entry("public.linkPrivacy", "Privacy Policy", "隐私政策"),
  entry("public.linkRestricted", "Restricted Items", "禁限寄规则"),
  entry("public.linkReportNotice", "Report Limitations", "报告声明"),
  entry("public.linkStaffSignIn", "Staff sign-in", "员工入口"),

  // Language Switcher
  entry("lang.enUS", "English", "English"),
  entry("lang.zhCN", "简体中文", "简体中文"),
  entry("lang.switchLabel", "Language selector", "切换界面语言"),
  entry("lang.saving", "Saving...", "保存中..."),

  // Workspace Context & Common Navigation
  entry("workspace.customerTitle", "My Workspace", "客户工作台"),
  entry("workspace.warehouseTitle", "Warehouse Center", "仓库作业中心"),
  entry("workspace.adminTitle", "Operations Admin", "运营管理后台"),
  entry("workspace.customerBadge", "CLIENT WORKSPACE", "客户工作空间"),
  entry("workspace.detailTitle", "Detail Workspace", "详情工作台"),
  entry("workspace.signOutStaff", "Sign out", "退出登录"),
  entry("workspace.signOutCustomer", "Sign out", "退出登录"),
  entry("workspace.securityLink", "Sign-in methods & security", "登录方式与账户安全"),
  entry("workspace.rolePrefix", "Role: {roles}", "岗位：{roles}", ["roles"]),
  entry("workspace.demoBadge", "Demo Mode", "演示模式"),
  entry("workspace.switchHome", "Website", "官网"),
  entry("workspace.switchCustomer", "Customer Portal", "客户中心"),
  entry("workspace.switchWarehouse", "Warehouse", "仓库台"),
  entry("workspace.switchAdmin", "Admin", "管理后台"),
  entry(
    "workspace.internalFooter",
    "{brand} {area} · Timezone {timeZone} · Immutable audit ledger enabled",
    "{brand} {area} · 时区 {timeZone} · 全操作实时写入不可变审计台账",
    ["brand", "area", "timeZone"],
  ),

  // Customer Tabs
  entry("tab.customer.account", "Account", "账户概览"),
  entry("tab.customer.orders", "Orders", "我的订单"),
  entry("tab.customer.newOrder", "New Inspection", "新建质检委托"),
  entry("tab.customer.cart", "Inspection Cart", "质检购物车"),
  entry("tab.customer.productHistory", "Product History", "历史商品"),
  entry("tab.customer.addresses", "Address Book", "地址簿"),
  entry("tab.customer.parcels", "Parcels", "包裹跟踪"),
  entry("tab.customer.items", "Items", "在库实物"),
  entry("tab.customer.reports", "Reports", "质检报告"),
  entry("tab.customer.billing", "Billing", "费用账单"),
  entry("tab.customer.support", "Support", "客服工单"),
  entry("tab.customer.actions", "Action Required", "待办事项"),
  entry("tab.customer.notifications", "Notifications", "消息通知"),

  // Public Homepage Key Blocks (enabling full / vs /zh parity)
  entry("home.heroEyebrow", "Independent Receiving & QC Studio in China", "中国独立收货查验与摄影质检中心"),
  entry(
    "home.heroTitle",
    "Know what arrived, what failed, and what to do next — before international shipping.",
    "发往海外前，先核清实收数量、实物测量与瑕疵证据，再做逐件处置。",
  ),
  entry(
    "home.heroSubtitle",
    "Inspect individual supplier samples (1–3 pcs) or small-batch inventory (10–100+ pcs) with calibrated flat-lay photos, 0.1 cm measurements, and QA-reviewed reports.",
    "支持单件打样复核（1–3 件）、中小批量逐件全检（10–100+ 件）、供应商样品横向对比与确认样比对。",
  ),
  entry("home.ctaPrimary", "Start an Inspection", "创建质检委托"),
  entry("home.ctaSecondary", "View Sample Report", "查看真实样板报告"),
  entry("home.servicesHeading", "Three Focused Inspection Services", "三大专注质检服务"),
  entry("home.processHeading", "Five Clear Stages from Supplier Parcel to Item Routing", "从国内快递到仓到逐件处置发运的五个透明阶段"),

  // Accessibility & UI States
  entry("a11y.skipToContent", "Skip to main content", "跳至主要内容"),
  entry("a11y.primaryNav", "Primary", "主导航"),
  entry("a11y.mobileNav", "Mobile Primary", "移动端主导航"),
  entry("a11y.footerNav", "Footer", "页脚导航"),
  entry("a11y.breadcrumb", "Breadcrumb", "面包屑导航"),
  entry("a11y.openMenu", "Open navigation menu", "展开导航菜单"),
  entry("a11y.closeMenu", "Close navigation menu", "关闭导航菜单"),

  // Lifecycle & Domain States
  entry("state.draft", "Draft", "草稿"),
  entry("state.awaiting_payment", "Awaiting Payment", "待付款"),
  entry("state.awaiting_samples", "Awaiting Samples", "待寄样到仓"),
  entry("state.samples_ready", "Samples Ready", "实物已到齐"),
  entry("state.queued", "Queued", "排队待检"),
  entry("state.inspecting", "Inspecting", "质检进行中"),
  entry("state.qa_review", "QA Review", "独立QA复核中"),
  entry("state.report_ready", "Report Ready", "报告已发布"),
  entry("state.closed", "Closed", "已结单"),
  entry("state.ready", "Ready", "可用就绪"),
  entry("state.quarantined", "Quarantined", "已隔离待核"),
  entry("state.pending", "Pending", "待处理"),
  entry("state.approved", "Approved", "已批准"),
  entry("state.published", "Published", "已发布"),
  entry("state.stale", "Stale (Source Updated)", "源文案已变更待更新"),
  entry("state.failed", "Failed", "失败"),

  // Backend Error Code Localization
  entry("error.UNAUTHORIZED", "Sign in to continue.", "请先登录后再继续操作。"),
  entry("error.FORBIDDEN", "Your current role does not have permission for this action.", "当前角色或作用域无权执行该操作。"),
  entry("error.NOT_FOUND", "Requested record was not found.", "未找到目标记录或无权查看。"),
  entry("error.INVALID_REQUEST", "Review the highlighted fields and try again.", "请求参数校验失败，请检查输入内容。"),
  entry("error.RECORD_CONFLICT", "This record changed concurrently; reload and retry.", "记录状态已发生冲突，请刷新后重试。"),
  entry("error.LOCALE_UNSUPPORTED", "The requested language is not registered.", "所选语言不受系统支持。"),
  entry("error.LOCALE_NOT_ENABLED", "This language is not enabled yet.", "该语言尚未正式启用。"),
  entry("error.NON_TRANSLATABLE_FACT_MUTATION", "Language switches cannot alter business facts such as SKU, address, or currency.", "切换语言不得篡改SKU、原地址或币种等业务事实。"),
  entry("error.STAFF_REAUTH_REQUIRED", "Recent MFA verification is required for this sensitive operation.", "执行该敏感操作需要近期完成 MFA 身份重认证。"),
  entry("error.SOD_VIOLATION", "Separation of duties prevents self-approval of this record.", "职责分离规则禁止由本人审批自己提交的内容。"),
  entry("error.HUMAN_TRANSLATION_LOCKED", "Approved human translation is locked against AI overwrite.", "已人工锁定译文禁止被 AI 自动草稿覆盖。"),
  entry("error.CATEGORY_NOT_ACTIVE", "This category or product type is not active for checkout.", "该商品类目或类型尚未开放正式下单。"),
  entry("error.CAPABILITY_NOT_READY", "Required warehouse capability is not ready or has been revoked.", "所需仓库能力尚未就绪或已被撤回。"),
  entry("error.MODULE_NOT_APPROVED", "Selected inspection module is not approved.", "所选质检模块尚未获批发布。"),
  entry("error.TEMPLATE_NOT_APPROVED", "Approved inspection or measurement template is missing.", "缺少已审批发布的质检或测量模板。"),
  entry("error.ACK_REQUIRED", "Accept all required Terms and scope disclosures before checkout.", "结账前须勾选确认服务条款与边界声明。"),
  entry("error.BENCHMARK_NOT_ACTIVE", "Selected Golden Sample benchmark is not active.", "所选确认样基准当前未处于有效激活状态。"),
  entry("error.CUSTODY_PAYMENT_REQUIRED", "Golden Sample custody contract must be paid before matching.", "确认样托管合同未结清付款前不可调用匹配。"),
  entry("error.BENCHMARK_EXPIRED", "Golden Sample custody term has expired.", "确认样托管合同已到期，需续存后方可匹配。"),
  entry("error.BENCHMARK_FROZEN", "Golden Sample benchmark is currently frozen.", "确认样基准当前处于冻结状态，暂不可匹配。"),
  entry("error.PRICE_CHANGED_RECONFIRM_REQUIRED", "Pricing updated since your last preview; confirm the new total to continue.", "价格或价目表版本已更新，请核对新金额并重新确认。"),
  entry("error.COMPARE_SIZE_MISMATCH_UNCONFIRMED", "Confirm size comparability before comparing differing sizes.", "横向对比不同尺码样品前须先确认可比性。"),
  entry("error.ORDER_NOT_VERIFIED_FOR_HISTORY", "Draft, unpaid, or cancelled orders cannot enter Product History.", "草稿、未付款或已取消订单不能沉淀为已核实商品历史。"),
  entry("error.MANUAL_QUOTE_REQUIRED", "This configuration requires structured manual review before payment.", "当前配置需要人工评估报价，暂不支持直接自助结账。"),
  entry("error.DRAFT_NOT_FOUND", "No saved anonymous estimate draft matches this browser session.", "当前浏览器会话未匹配到已保存的匿名估价草稿。"),
  entry("error.DRAFT_REVOKED", "This anonymous estimate draft has been deleted or revoked.", "该匿名估价草稿已被删除或撤销。"),
  entry("error.DRAFT_CLAIMED_BY_OTHER_ACCOUNT", "This anonymous estimate draft was already claimed by another account.", "该匿名估价草稿已被其他账号认领。"),
  entry("error.DRAFT_REVISION_CONFLICT", "This draft changed in another tab; refresh before claiming.", "该草稿在其他标签页发生了变更，请刷新后重试。"),
  entry("error.DRAFT_EXPIRED_CONFIRMATION_REQUIRED", "This draft has expired; review live prices and confirm restore before claiming.", "该匿名草稿已过期，请核对实时目录与价格并确认恢复。"),
  entry("error.PRICE_CHANGE_CONFIRMATION_REQUIRED", "Published prices changed since your estimate; review differences and confirm.", "自上次估价后价目表已更新，请核对新旧差价并重新确认。"),
  entry("error.DRAFT_ITEMS_UNAVAILABLE", "Some draft items or modules are discontinued/unavailable; choose remove affected or request a manual quote.", "草稿中包含已停售或不可用的商品/模块/基准，请选择移除受影响项或转人工报价。"),
  entry("error.NO_CLAIMABLE_GROUPS_REMAINING", "No eligible product groups remain after removing unavailable items.", "移除不可用项后暂无可认领的商品组，建议转人工咨询报价。"),
  entry("error.CART_CONFLICT_STRATEGY_REQUIRED", "Your account already has an active cart; choose merge, replace, or keep separate.", "当前账号已有未结账购物车，请选择合并、替换或另建独立草稿。"),
  entry("error.CART_REVISION_CONFLICT", "Your active cart changed concurrently; refresh before retrying.", "您的现有购物车已在其他页面更新，请刷新后重试。"),
  entry("error.PRICING_UNAVAILABLE", "No published pricing book is currently effective; your draft inputs remain preserved.", "当前暂无生效价格表，您的草稿输入已完整保留。"),
  entry("error.REFERENCE_SAMPLE_REQUIRED", "Select an active paid Golden Sample benchmark before claiming a matching group.", "认领基准匹配组前须先选择一个有效且已结清保管费的确认样基准。"),
  entry("error.OCR_DISABLED", "OCR helper is currently disabled; you may continue ordering or entering size charts manually.", "OCR 识别辅助当前未启用；您可以继续手工下单或手工填写尺码表。"),
  entry("error.OCR_BUDGET_EXCEEDED", "The OCR provider has reached its monthly budget cap; please continue manually or switch providers.", "当前 OCR 供应商已达本月预算上限，请改用手工录入或联系管理员切换引擎。"),
  entry("error.OCR_PROVIDER_RATE_LIMITED", "The OCR provider is temporarily rate-limited; retry shortly or continue manually.", "当前 OCR 供应商触发并发或调用限流，请稍后重试或继续手工录入。"),
  entry("error.OCR_JOB_CANCELLED", "This OCR job was cancelled by an administrator.", "该 OCR 识别任务已被管理员取消。"),
  entry("error.OBJECT_NOT_READY", "Complete file upload before running OCR or accessing this object.", "请先完成文件上传与核验后再发起 OCR 识别或访问对象。"),
  entry("error.PROVIDER_ELIGIBILITY_BLOCKED", "Provider activation is blocked because required credentials or compliance checks are incomplete.", "供应商尚未满足启用条件（缺少有效凭证或未通过合规检查），已拦截启用。"),
  entry("error.BODY_SIZE_CONFIRMATION_REQUIRED", "Body-size reference tables require explicit customer confirmation before locking as garment specs.", "检测到人体参考尺码线索，必须由客户人工确认转换逻辑后方可锁定为成衣质检规格。"),
  entry("error.LOW_CONFIDENCE_OR_CONFLICT_UNCONFIRMED", "Review low-confidence cells and half/full circumference warnings before confirming this spec.", "请先核对并确认低置信度单元格及半围/整围语义冲突项后再锁定规格。"),
  entry("error.SUGGESTED_TOLERANCE_CONFIRMATION_REQUIRED", "Explicitly confirm platform-suggested tolerance defaults before locking this spec.", "使用平台建议公差模板须经客户明确勾选确认后方可锁定。"),
  entry("error.SPEC_VERSION_IMMUTABLE", "Confirmed measurement specs are locked; create a new revision to make changes.", "已确认锁定的尺码规格版本不可修改，请基于该版本创建新修订版。"),
  entry("error.SPEC_TARGET_AND_TOLERANCE_REQUIRED", "Provide positive target values and +/- tolerances on every row, or select record_actual_only.", "规格模式下所有行均需填写正数目标值与公差，或切换为仅记录实测值。"),
  entry("error.MIXED_UNIT_CONFLICT", "Conflicting cm and inch units detected; select a unified unit and verify rows.", "检测到 cm 与 inch 混合单位，请统一规格单位并核对行数据。"),
  entry("error.HISTORY_REUSE_REQUIRES_CONFIRMED_SPEC", "Only confirmed or superseded spec versions can be reused.", "仅可复用已确认或已替代的历史正式规格版本。"),
  entry("error.SPEC_REVISE_REQUIRES_CONFIRMED", "Only confirmed or superseded spec versions can be revised into a new version.", "仅可基于已确认或已替代的正式规格版本发起新修订。"),
  entry("error.MERCHANT_INSTANCE_MISMATCH", "Webhook or transaction belongs to a different merchant account instance.", "回调或交易归属于不同的商户账号实例，已拒绝跨商户混用。"),
  entry("error.MERCHANT_ACCOUNT_MISMATCH", "Stripe external account ID does not match the configured merchant instance.", "Stripe 外部账号 ID 与已配置的商户实例不一致。"),
  entry("error.ORIGINAL_MERCHANT_UNAVAILABLE", "The originating merchant account is unavailable or revoked; route to manual finance reconciliation.", "原收款商户实例已不可用或密钥已吊销，请转入财务人工核对与处理。"),
  entry("error.MERCHANT_HAS_OPEN_OBLIGATIONS", "Merchant instance still has pending checkouts, open disputes, or unresolved refunds.", "该商户实例仍有未结账会话、处理中争议或待办退款，暂不可直接停用/退役。"),
  entry("error.MERCHANT_NOT_ACCEPTING_NEW", "Target merchant instance cannot accept new checkouts in its current state.", "目标商户实例当前状态不允许承接新收款。"),
  entry("error.SERVER_ERROR", "The operation failed. Please retry or contact support.", "系统处理失败，请重试或联系技术支持。"),

  // Unified Notifications & Three-Portal Bell
  entry("bell.label", "Notifications", "通知中心"),
  entry("bell.unreadCount", "{count} unread notifications", "有 {count} 条未读通知", ["count"]),
  entry("bell.openInbox", "Open full inbox", "查看全部通知"),
  entry("bell.empty", "No notifications yet.", "暂无消息通知"),
  entry(
    "bell.todoNotice",
    "Marking a notification as read does not complete or close Action Required tasks.",
    "将通知标记为已读不会关闭对应的待办事项（请前往具体业务完成实际操作）。",
  ),
  entry("inbox.securityCategory", "Security & Governance", "安全与权限"),
  entry("inbox.announcementsCategory", "Announcements", "系统公告"),
  entry("inbox.channelInApp", "In-App", "站内"),
  entry("inbox.channelEmail", "Email", "邮件"),

  // Wave 37 Review & Pay Error Codes
  entry("error.CART_ALREADY_CONVERTED", "This cart has already been paid and converted into an order.", "该购物车已支付并转化为正式订单。"),
  entry("error.CART_EXPIRED", "This cart has expired. Reactivate or re-price your selections before paying.", "该购物车已过期，请重新核价后再支付。"),
  entry("error.BENCHMARK_VERSION_CHANGED", "The selected Golden Sample benchmark was updated. Refresh and verify before paying.", "所选确认样基准版本已变更，请刷新核对后再支付。"),
  entry("error.CHANNEL_DISABLED", "The selected payment channel is disabled or not ready in this environment.", "所选支付渠道在当前环境未启用或未就绪。"),
  entry("error.MERCHANT_NOT_CONFIGURED", "No active payment merchant instance is configured for checkout.", "暂无可用主收款商户实例，请联系平台管理员。"),
  entry("error.TERMS_VERSION_STALE", "Legal terms have updated. Review and accept the latest published Terms before paying.", "协议条款已更新，请先阅读并确认最新条款后再提交支付。"),
  entry("error.PAYMENT_PROCESSING", "A payment attempt or verification is already in progress for this order.", "该订单已有正在处理或待核验的付款请求，请勿重复提交。"),
  entry("error.CART_NOT_FOUND", "Inspection cart was not found.", "未找到对应的质检购物车。"),
  entry("error.EMPTY_CART", "Add at least one service group before checking out.", "请先至少添加一个质检服务组后再核价结算。"),
  entry("error.LIVE_PAYMENTS_DISABLED", "Live payments are not enabled in this environment yet.", "当前环境尚未开启正式环境收款。"),
  entry("error.STRIPE_UNAVAILABLE", "Stripe payment credentials or session are currently unavailable for this merchant.", "当前收款商户的 Stripe 凭据或收银台暂不可用。"),
  entry("error.ORDER_CANCELLED", "This unpaid order was cancelled and cannot accept payment.", "该未支付订单已取消，无法继续发起支付。"),
  entry("error.ORDER_ON_HOLD", "This order is currently on hold and cannot accept payment until released.", "该订单当前处于挂起状态，解除挂起前无法支付。"),
  entry("error.ORDER_NOT_PAYABLE", "This order cannot accept payment in its current state.", "该订单当前状态不支持发起支付。"),
  entry("error.REFERENCE_SAMPLE_FROZEN", "The selected Golden Sample benchmark is frozen and cannot be matched right now.", "所选确认样基准当前处于冻结状态，暂不可用于新订单比对。"),
  entry("error.REFERENCE_SAMPLE_EXPIRED", "The selected Golden Sample benchmark has expired.", "所选确认样基准已过有效期。"),
  entry("error.QUOTE_EXPIRED", "This quote has expired. Renew the quote or reprice your cart before paying.", "当前报价已过有效期，请先刷新报价后再继续付款。"),
  entry("error.PAYMENT_MODE_MISMATCH", "This payment attempt belongs to a different Stripe mode or merchant environment.", "当前付款尝试与收款环境或渠道模式不匹配，请重新发起结算。"),
  entry("error.CHECKOUT_UNAVAILABLE", "Checkout session is temporarily unavailable; please retry in a moment.", "收银台暂不可用，请稍后重试。"),
  entry("error.TERMS_UNAVAILABLE", "Published Terms of Service are currently unavailable.", "当前暂无已发布的有效服务条款，请稍后再试或联系支持。"),
  entry("error.IDEMPOTENCY_CONFLICT", "This idempotency key was already used with different request parameters.", "同一幂等请求键被用于了不同的参数内容，请刷新页面后重新提交。"),
  entry("error.ACCOUNT_SERVICE_RESTRICTED", "Your account is currently restricted from submitting new paid checkouts.", "您的账号当前处于受限状态，暂不可创建新质检订单或发起结算。"),
  entry("error.REFERENCE_SAMPLE_NOT_FOUND", "Referenced Golden Sample benchmark was not found.", "未找到指定的确认样基准档案。"),
  entry("error.BENCHMARK_CATEGORY_MISMATCH", "The selected Golden Sample benchmark does not belong to this service group's product category.", "所选确认样基准所属商品类目与当前服务组不一致。"),
  entry("error.CART_NOT_EDITABLE", "Release or void the active order quote before modifying service groups in this cart.", "当前购物车已绑定待支付订单报价，请先释放该报价后再修改服务组。"),
  entry("error.ALREADY_PAID", "This order or cart has already been paid.", "该订单或购物车已完成支付，无需重复操作。"),

  // Wave 38 Send Your Items & Parcel Attribution Error Codes
  entry("error.PAYMENT_REQUIRED_FOR_SEND_ITEMS", "Complete payment first to unlock Send Your Items for this order.", "请先完成订单付款以解锁寄送样品（Send Your Items）与运单绑定。"),
  entry("error.ORDER_NOT_ACCEPTING_PARCELS", "This order is not accepting new parcel registrations in its current state.", "该订单当前状态不再接受新的寄样包裹登记。"),
  entry("error.SERVICE_GROUP_NOT_IN_ORDER", "Selected service group does not belong to this paid order.", "所选服务组不属于当前已付款订单。"),
  entry("error.ORDER_LINE_NOT_IN_ORDER", "Selected order line does not belong to this order.", "所选订单明细行不属于当前订单。"),
  entry("error.PURCHASE_MATERIAL_NOT_FOUND", "Referenced purchase material does not belong to your account.", "未找到对应的已上传采购资料或无权访问。"),
  entry("error.PARCEL_NOT_LINKED_TO_ORDER", "This parcel tracking record is not linked to the specified order.", "该快递预报尚未关联当前订单。"),
  entry("error.PARCEL_LOCKED_AFTER_RECEIPT", "This parcel has already been unpacked or identified at the warehouse; submit a verification response or support case for controlled adjustments.", "该包裹已在仓库拆包清点或核验，关联关系已锁定；如需变更请通过核验待办或客服工单处理。"),
  entry("error.PARCEL_OWNER_UNVERIFIED", "Verify customer ownership of this parcel before dispatching candidate-order attribution confirmation.", "请先核验并绑定包裹所属客户后再发送同类多委托确认请求。"),
  entry("error.ATTRIBUTION_REQUEST_ALREADY_PENDING", "A customer attribution confirmation request is already pending for this parcel.", "该包裹已有待客户确认的多委托归属请求。"),
  entry("error.CANDIDATE_ORG_MISMATCH", "Candidate targets must belong strictly to the parcel owner organization and have confirmed payment.", "候选委托与服务组必须严格属于当前包裹所属客户且已完成付款。"),
  entry("error.ATTRIBUTION_ALREADY_RESOLVED", "This parcel attribution request has already been resolved.", "该包裹归属确认请求已处理完成，无法重复提交。"),
  entry("error.PARCEL_ALREADY_CLAIMED", "This parcel or tracking number has already been claimed or bound to your account.", "该包裹或运单号已绑定至您的账户，请勿重复认领。"),
  entry("error.TRACKING_CLAIM_CONFLICT", "This tracking number cannot be self-claimed right now. Contact support if you believe there is an error.", "当前运单暂不支持自助认领，如有疑问请联系客服核实。"),
  entry("error.REPORT_ALREADY_PUBLISHED_USE_DISPOSITION", "This order already has a published report; arrange item returns or shipping via standard dispositions.", "该订单已发布正式质检报告，请前往处置发运页面办理退货或转寄。"),
  entry("error.EXIT_REQUEST_ALREADY_REVIEWED", "This pre-report exit request has already been reviewed by the warehouse.", "该报告前异常退出申请已完成仓库审核。"),
  entry("error.RECEIVING_PROFILE_MISSING", "Customer permanent receiving code is not initialized.", "账户专属收件识别码尚未初始化。"),
  entry("error.WAREHOUSE_ADDRESS_UNAVAILABLE", "No active Chinese warehouse receiving address is currently configured.", "当前暂无可用中文收货仓址配置，请联系客服确认。"),
  entry("error.ATTRIBUTION_QTY_MISMATCH", "Allocated quantities across candidate orders must equal the observed parcel item count.", "各候选订单分配件数之和必须与仓库实收清点件数一致。"),
  entry("error.DUPLICATE_ATTRIBUTION_TARGET", "Each candidate order or service group can only appear once per confirmation.", "单次归属确认中不可重复指定同一候选订单或服务组。"),
  entry("error.DESTINATION_REQUIRED", "Provide a domestic forward or seller return destination address for pre-report exit.", "选择退回商家或直发转寄时，请提供完整收件人与地址信息。"),

  // Wave 39 Manual Quote Claim & Order Conversion Error Codes
  entry("error.MANUAL_QUOTE_IDENTITY_MISMATCH", "This manual quote belongs to another verified email or customer account and cannot be claimed by your account.", "该人工报价绑定于其他已验证邮箱或客户账号，当前账号无权查看或认领。"),
  entry("error.QUOTE_SUPERSEDED", "This manual quote version has been replaced by a newer revision. Open the latest quote version to continue.", "该报价版本已被运营团队发布的更新版本替代，请查看最新有效版本。"),
  entry("error.QUOTE_DECLINED", "This manual quote was already declined and cannot be converted into an order.", "该人工报价已被拒绝，无法继续转为正式订单。"),
  entry("error.QUOTE_WITHDRAWN", "This manual quote was withdrawn by the operations team.", "该人工报价已被运营团队撤回，不再有效。"),
  entry("error.QUOTE_VERSION_MISMATCH", "The active manual quote version changed while you were reviewing it. Refresh and confirm the latest version.", "人工报价版本已更新，请刷新并确认最新报价版本后再提交。"),
  entry("error.EXISTING_CART_CHOICE_REQUIRED", "Choose whether to keep your existing draft cart separate or clear it before claiming this manual quote.", "检测到您存在待结算购物车草稿，请明确选择“保留并单独建单”或“清空旧草稿后建单”。"),
  entry("error.MANUAL_QUOTE_CURRENCY_UNSUPPORTED", "Only USD manual quotes are enabled for direct online payment conversion.", "当前仅支持美元（USD）人工报价在线转单支付，其他币种请联系客服线下/专项处理。"),
  entry("error.INQUIRY_ALREADY_CONVERTED", "This inquiry has already been converted or closed.", "该咨询单已成交建单或关闭，无需重复认领。"),
  entry("error.MANUAL_QUOTE_CART_IMMUTABLE", "Manual-quote carts are bound to the accepted quote version and cannot be repriced, released, or modified as a standard cart.", "人工报价关联的购物车已锁定至当前接受的报价版本，不可作为普通购物车改价、编辑服务组或释放。"),
  entry("error.MANUAL_QUOTE_RENEWAL_REQUIRED", "This expired order originated from a structured manual quote. Contact support or request a refreshed manual quote rather than auto-repricing.", "该已过期订单来自结构化人工报价，不支持自动重算标准目录价格，请联系客服重新出具人工报价。"),

  // Wave 40 Customer Instructions, Bidirectional Translation & Scope Authorization Error Codes
  entry("error.INSTRUCTION_NOT_FOUND", "Inspection instruction or specification change request not found.", "未找到对应的质检追加指令或规格变更申请。"),
  entry("error.INSTRUCTION_VERSION_STALE", "This instruction assessment or quote version was updated while you were reviewing it. Refresh and review the latest version.", "该追加指令的评估或报价版本已更新，请刷新后确认最新版本。"),
  entry("error.INSTRUCTION_NOT_ACTIONABLE", "This instruction is not in an actionable state for the requested operation.", "当前追加指令所处状态不支持执行此操作。"),
  entry("error.INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT", "This instruction involves specification, fee, or execution-stage impact and must be processed through the structured Instructions Workbench.", "该指令涉及规格、费用或执行阶段变更，须通过结构化追加指令工作台完成评估与客户授权，不可直接以简单工单确认替代。"),
  entry("error.HIGH_RISK_TRANSLATION_UNCONFIRMED", "Confirm the bilingual translation of this high-risk instruction before assessment or customer authorization.", "高风险追加指令或范围评估在确认执行前，必须先人工核对并确认双语译文。"),
  entry("error.HIGH_RISK_CONFIRMATION_REQUIRED", "Check all required high-risk impact confirmations before authorizing this instruction.", "提交授权前，请勾选所有高风险影响、费用、破坏性测试或仅实测确认项。"),
  entry("error.TRANSLATION_FACT_INTEGRITY_FAILED", "Translation verification detected altered or missing numbers, units, tolerances, or identifiers.", "译文一致性校验发现数值、单位、公差或业务编号缺失或被改动，已拦截确认。"),
  entry("error.FEE_WAIVER_APPROVAL_REQUIRED", "Zero-fee paid scope adjustments require authorized super_admin fee-waiver approval with recent MFA.", "付费增项减免至零费用须由超级管理员通过近期二次认证并登记减免原因后批准。"),
  entry("error.REPORT_ALREADY_PUBLISHED_USE_REVISION", "The inspection report has already been published. Direct approval is disabled; handle via post-publish revision authorization.", "报告已正式发布，禁止直接确认覆盖；须走发布后修订与客户授权流程。"),
  entry("error.INSTRUCTION_ALREADY_APPROVED_OR_PAID", "Approved, paid, or closed instructions cannot be cancelled or superseded directly.", "已批准、已付款或已完结的指令不可直接取消或替代。"),
  entry("error.ORDER_NOT_PAID", "Complete base order payment before issuing a paid supplemental instruction charge or refund adjustment.", "请先完成主订单付款，再签发或授权涉及费用的追加指令补款或减免。"),

  // Wave 41 Label Templates, Controlled Local Print Bridge & Readback Error Codes
  entry("error.LABEL_TEMPLATE_VALIDATION_FAILED", "Label template failed geometry, barcode quiet-zone, overlap, or privacy field checks.", "内部标签模板未通过尺寸、条码最小宽度/静区、元素重叠或隐私字段安全校验。"),
  entry("error.LABEL_TEMPLATE_IMMUTABLE", "Published or archived label template versions cannot be edited in place; create a new draft version.", "已发布或归档的标签模板版本不可原地修改，请基于历史创建新草稿版本。"),
  entry("error.CARRIER_WAYBILL_FORBIDDEN", "Internal warehouse templates must not mimic or redraw external carrier waybills.", "仓库内部热敏标签禁止模仿、重绘或伪造外部承运商电子面单。"),
  entry("error.PRINT_BRIDGE_ENDPOINT_INVALID", "Local print bridge endpoint must use http/https on 127.0.0.1 or localhost with an explicit port.", "本地打印桥接地址仅允许绑定 127.0.0.1 或 localhost 回环地址及显式端口，禁止指向任意内网或外部主机。"),
  entry("error.PRINTER_OFFLINE_USE_FALLBACK", "Configured thermal printer bridge is offline or unpaired; retry with browser PDF 100%-scale fallback.", "目标热敏打印机当前离线、未批准或未完成配对，请改用浏览器/PDF 100% 实际尺寸备用打印。"),
  entry("error.PRINT_JOB_NO_FAILED_ITEMS", "No failed stickers remain on this print job; already printed or verified stickers will not be re-dispatched.", "当前打印任务没有失败标签待重试，系统不会重复提交已成功打印或已核验的标签。"),
  entry("error.PRINT_JOB_NOT_CANCELLABLE", "Only unexecuted print jobs in generated or queued state can be cancelled.", "仅未下发执行的已生成或排队中打印任务允许取消。"),
  entry("error.TEST_LABEL_NOT_FOR_PRODUCTION", "Test print barcodes (TEST-*) cannot enter production warehouse receiving, inspection, or dispatch workflows.", "测试打印条码（TEST-*）禁止进入正式收货、质检、库位或发运回读核验流程。"),
  entry("error.REPRINT_REASON_REQUIRED", "Provide an explicit reprint reason when reprinting an existing label; no duplicate entity ID will be created.", "重打已有标签必须填写明确原因；重打会作废旧贴纸并保留原实物唯一编号。"),
  entry("error.WAREHOUSE_SCOPE_DENIED", "Your account does not have permission for this warehouse's printers, templates, or print jobs.", "当前账号无权访问或操作所属仓库之外的打印机、标签模板或打印任务。"),
  entry("error.BRIDGE_AUTH_FAILED", "Local print bridge HMAC signature or dispatch ticket verification failed.", "本地打印桥接 HMAC 签名或短期下发凭据校验未通过。"),
  entry("error.LABEL_READBACK_MISMATCH", "Scanned barcode or QR payload does not match any active sticker on the target object or print job.", "扫码回读内容与目标实物或打印任务的有效贴纸编号不一致，请复核贴标是否正确。"),

  // Wave 42 Receiving, Unpacking, Identification & Readback Error Codes
  entry("error.OVERAGE_EXCEEDS_DECLARED_QTY", "Received item count exceeds remaining unlinked declared positions. Record extra items as uncommissioned overage.", "实收件数超出当前委托行剩余待绑定数量，请将多出实物单独登记为未委托多收件（overage）。"),
  entry("error.COMPONENT_CANNOT_BE_ASSIGNED_INDEPENDENTLY", "Set components belong to their parent physical unit and cannot be commissioned or billed separately.", "套装子组件必须随主件共同建档与处置，禁止独立绑定委托或单独计费。"),
  entry("error.ITEM_ALREADY_ASSIGNED", "One or more selected physical items are already linked to an active inspection order.", "所选实物中存在已绑定有效质检委托的对象，无法重复关联。"),
  entry("error.UNIDENTIFIED_ITEMS_REMAINING", "Complete identification of all received physical items before confirming a SKU-level shortage.", "当前包裹或关联收货包裹内仍有未核身实物，核身清点完成前禁止虚构或提前确认 SKU 级短缺。"),
  entry("error.UNPACK_INCOMPLETE_EMPTY", "Record at least one physical item or confirm an empty parcel before marking unpacking complete.", "标记拆包完成前，请至少建档一件实物或显式确认为空包裹异常。"),
  entry("error.RECEIVING_SESSION_CLOSED", "This continuous receiving session has been closed. Start a new session before scanning.", "当前连续收货扫码会话已结束，请先开启新的收货会话后再扫描。"),
  entry("error.RECEIVING_EXCEPTION_ALREADY_RESOLVED", "This receiving exception has already been resolved.", "该收货异常记录已处理完成，无需重复解决。"),
  entry("error.WAREHOUSE_LOCATION_MISMATCH", "The selected storage location or workstation does not belong to the active warehouse.", "所选库位或工位不属于当前操作所属仓库，请重新核对。"),
  entry("error.DUPLICATE_WAYBILL_SCAN", "This carrier tracking number was already checked in; review the existing parcel instead of creating a duplicate.", "该卖家运单已完成入仓实收登记，请直接查看已有包裹记录，系统禁止重复建包。"),
  entry("error.LABEL_READBACK_REQUIRED_BEFORE_INSPECTION", "Complete physical barcode readback verification on all labeled items before entering the inspection queue.", "请先完成贴标实物的扫码回读核验，回读通过前禁止推进至质检执行队列。"),

  // Wave 43 Physical Sampling Plans & Batch Task Compilation Error Codes
  entry("error.SAMPLING_EXCEEDS_PURCHASED_SCOPE", "Selected sample count or module coverage exceeds the customer's paid scope quota.", "所选抽检件数或模块覆盖数量超出客户已购检测范围额度。"),
  entry("error.SAMPLING_TARGET_MISSING", "Requested SKU, color, or size lacks enough identified candidates; silent substitution is forbidden.", "指定款式/颜色/尺码的已核身候选实物数量不足，系统禁止静默换样替代。"),
  entry("error.SAMPLING_PLAN_ALREADY_LOCKED", "A sampling plan is already locked for this scope; silent re-rolling of candidates is forbidden.", "该委托范围已锁定选样计划或历史随机种子候选集，禁止重复锁样或重掷筛选。"),
  entry("error.SAMPLING_CANDIDATES_INSUFFICIENT", "Insufficient identified, readback-verified physical candidates are available for this sampling or module constraint.", "满足当前抽检方式或独立样本模块（dedicated_sample）约束的已核身可用实物不足。"),
  entry("error.ITEM_ALREADY_INSPECTED_NO_SILENT_REPLACE", "Inspection has already started or results exist for this sample; silent replacement is blocked.", "该实物已进入质检或已有实测记录，禁止静默替换样本（请按复测或异常流程处理）。"),
  entry("error.REPLACEMENT_OUT_OF_SCOPE", "Replacement outside the originally approved SKU/group scope requires explicit customer or supervisor authorization.", "超出原批准规格/服务组范围的实物替换必须获得客户或主管显式授权。"),
  entry("error.SAMPLING_PLAN_ALREADY_STARTED", "This sampling plan cannot be cancelled or recompiled because execution has already started or it was cancelled.", "该选样批次已开始执行或已撤销，无法再取消未开检计划或重新锁样。"),
  entry("error.COMPARE_GROUP_INCOMPLETE", "Comparison group requires all ordered members to arrive and finish readback verification before compilation.", "比较组（compare）必须待全部对照样本齐套且完成核身回读后才可编译执行任务。"),
  entry("error.CALIBRATION_EXPIRED_OR_MISSING", "Required warehouse device calibration or certified inspector skill grant is missing or expired.", "执行该批次所需的仓库设备校准或质检员技能资质已过期或未就绪。"),
  entry("error.CANDIDATE_NOT_IDENTIFIED", "Selected physical unit must be identified, in custody, and label readback-verified before sampling.", "候选物理实物必须已完成收货核身、在库保管且通过标签扫码回读后方可入选抽检。"),

  // Wave 44 Instruction Task-Version Binding & Bilingual Execution Read Error Codes
  entry("error.INSTRUCTION_ALREADY_APPLIED", "This instruction has already been bound and applied to inspection tasks.", "该追加指令已正式绑定并应用到质检任务版本，禁止重复应用。"),
  entry("error.INSTRUCTION_NOT_APPLICABLE", "Only approved instructions with confirmed authorization can be bound to tasks.", "仅已完成批准授权的追加指令可绑定至真实质检任务（未批/已撤回/已替代不可应用）。"),
  entry("error.INSTRUCTION_PAYMENT_REQUIRED", "The supplemental fee obligation must be paid and confirmed before binding to tasks.", "付费追加指令的补款账单必须实付确认后方可生效绑定至质检任务。"),
  entry("error.TASK_VERSION_CONFLICT", "Target inspection task revision changed concurrently; reload task state before binding or acknowledging.", "目标质检任务版本号发生并发变更，请刷新任务最新状态后再执行绑定或已读确认。"),
  entry("error.TASK_OUT_OF_INSTRUCTION_SCOPE", "One or more specified tasks do not match the authorized order, line, SKU, or group scope.", "所选质检任务超出该指令已批准的订单、行项目、SKU 或服务组范围。"),
  entry("error.NO_TARGET_TASKS_COMPILED", "No compiled non-void inspection tasks exist yet matching this instruction scope.", "当前尚无匹配该指令目标范围的已编译有效质检任务，无法标记为已应用（applied）。"),
  entry("error.ORDER_NOT_ACTIONABLE", "Orders that are cancelled or closed cannot accept new task bindings or supplemental proposals.", "已取消或已结案的订单不支持继续绑定任务或发起追加变更。"),

  // Wave 45 Professional Three-Column Inspection Workbench Error Codes
  entry("error.SEMANTIC_FACT_MISMATCH", "Translated finding text failed numerical/negation fact integrity check; review wording or explicitly acknowledge warnings.", "发现备注译文的数值、单位或否定语义事实核对未通过，请人工核对修正或显式确认保留。"),
  entry("error.INVALID_CAMERA_PRESET", "Selected camera preset does not exist in the measurement camera preset catalog.", "所选推荐机位预设不存在，请选择有效机位预设。"),
  entry("error.CAMERA_PRESET_INACTIVE", "Selected camera preset is currently disabled in the measurement template catalog.", "所选推荐机位预设当前已在模板库中停用。"),
  entry("error.EXCEPTION_ALREADY_RESOLVED", "This workbench exception record has already been marked resolved.", "该工作台异常记录已处于已解决状态，无需重复处理。"),
  entry("error.SOURCE_TEXT_REQUIRED", "Finding note text is empty; record an observation note before running translation.", "发现原备注内容为空，请先录入观察备注后再发起翻译。"),
  entry("error.TRANSLATION_TEXT_REQUIRED", "English translation text cannot be empty when saving or confirming finding notes.", "保存或确认双语发现备注时，英文译文内容不能为空。"),
  entry("error.INVALID_EVIDENCE_MEDIA", "All attached exception evidence media must be ready and owned by the task, order, or organization.", "关联的异常凭证媒体必须均已就绪，且属于当前任务、订单或客户组织。"),

  // Wave 46 Comparison Desk, Golden Sample Vault/Callout & Putaway Capacity/Weight Conservation Error Codes
  entry("error.NOT_A_GROUP_TASK", "This inspection task does not belong to a comparison or reference group.", "当前质检任务不属于横向比较组或确认样对照任务。"),
  entry("error.CROSS_CATEGORY_COMPARISON_FORBIDDEN", "Samples from different product categories cannot be assessed as comparable.", "不同品类的实物严禁标记为同条件可比或跨品类横向对比。"),
  entry("error.COMPARISON_GROUP_INCOMPLETE", "All comparison group members must arrive, be identified, and pass readback verification before comparability confirmation.", "比较组全员实物到齐、核身且完成标签扫码回读前，禁止确认可比或伪装齐套。"),
  entry("error.INVALID_COMPARISON_MEMBERS", "Side-by-side comparison evidence requires at least two valid members from the same group.", "同框对比照至少须关联同一比较组内的两件及以上有效实测样本。"),
  entry("error.UNOWNED_ITEM", "Golden sample candidate items must be matched to an owning customer organization.", "未认领的无主实物不可申报为客户确认样候选基准。"),
  entry("error.BENCHMARK_IN_USE", "Golden sample benchmark is currently checked out to another inspection task; reseal it to the vault before reuse.", "该确认样基准正在被其他对照任务调用出库中，须先完成复封归位方可再次调用。"),
  entry("error.BENCHMARK_NOT_CHECKED_OUT", "Golden sample benchmark is not currently checked out for a callout task.", "该确认样基准当前未处于外借调用状态，无需重复复封。"),
  entry("error.LOCATION_UNAVAILABLE", "Target storage location is inactive or frozen.", "目标库位当前处于停用或盘点冻结状态，禁止上架或移库。"),
  entry("error.LOCATION_CAPACITY_EXCEEDED", "Target storage location unit capacity (occupied + reserved) would be exceeded.", "目标库位物理占用与有效预留件数之和已达上限，禁止超容上架。"),
  entry("error.LOCATION_WEIGHT_EXCEEDED", "Target storage location maximum physical weight limit would be exceeded.", "放入该实物后将超出目标库位最大承重上限（g），请改选其他库位。"),
  entry("error.CONTAINER_CAPACITY_EXCEEDED", "Target warehouse container capacity limit would be exceeded.", "目标周转箱/托盘容量已满，禁止继续装入实物。"),
  entry("error.CONTAINER_INACTIVE", "Target warehouse container is inactive or retired.", "目标周转容器已停用或退役。"),
  entry("error.RESERVATION_INVALID", "Storage location reservation is inactive, expired, or bound to another location.", "所选库位预留记录已失效、过期或不属于当前目标库位。"),
  entry("error.CROSS_WAREHOUSE_MOVE_FORBIDDEN", "Putaway and vault sealing cannot span separate physical warehouses directly.", "上架移库与确认样封存严禁跨越不同物理仓库直接操作。"),
  entry("error.GOLDEN_VAULT_REQUIRES_BENCHMARK", "Items placed into a Golden Sample vault zone must have an approved or sealed Golden Sample benchmark.", "仅已获独立复核批准或已封存的确认样基准实物可放入确认样专柜区（reference）。"),
  entry("error.INVALID_BENCHMARK_STATE", "Benchmark state does not permit this transition.", "当前确认样基准状态不允许执行该流转操作。"),
  entry("error.BENCHMARK_QA_REQUIRED", "Independent QA approval is required before sealing a Golden Sample candidate to the vault.", "确认样候选基准须先通过独立复核（非发起人自审）后方可执行封存入柜。"),

  // Wave 47 Customer Address Book & Dispatch Snapshot Error Codes
  entry("error.MEMBER_CODE_FIELD_RETIRED", "Forwarder member identifiers must remain inside the recipient or detail address text; standalone member_code fields are no longer used.", "集运仓会员识别文字请直接保留在收件人或详细地址原文中，不再提供独立的 member_code 必填栏位。"),
  entry("error.CONFIRMATION_REQUIRED", "Review and confirm the parsed address fields before saving.", "提交保存粘贴解析后的地址前，请先核对全部解析字段并勾选人工确认。"),
  entry("error.DEFAULT_FORWARDER_TYPE_INVALID", "Only freight forwarder addresses can be marked as the default forwarder.", "仅“集运仓地址 (freight_forwarder)”可设为默认集运仓；卖家退货地址严禁设为默认集运仓。"),
  entry("error.DEFAULT_ADDRESS_ACTION_REQUIRED", "Select a replacement default freight forwarder or explicitly clear the default before archiving.", "归档当前默认集运仓前，请先指定替补默认集运仓或确认清空默认集运仓。"),
  entry("error.ADDRESS_NOT_DOMESTIC_DELIVERABLE", "Selected address is not eligible for automated domestic China shipping.", "所选地址属于非大陆可自动派送范围（如港澳台/境外或待核实地址），不可直接用于国内自动出库派送。"),
  entry("error.MASKED_PHONE_NOT_DISPATCHABLE", "Masked phone numbers cannot be locked into a formal shipping address snapshot.", "脱敏手机号仅作展示，不可直接作为正式发运收件联系方式。"),
  entry("error.STAFF_CONFIRMATION_REQUIRED", "Manual unstandardized domestic shipping snapshots require staff confirmation.", "非标手工国内地址快照须由授权员工核实确认。"),

  // Wave 48 Unified Five-Mode Freight Engine Error Codes
  entry("error.FREIGHT_MANUAL_QUOTE_REQUIRED", "This destination or template requires an explicit manual freight quote from staff.", "当前目的地或运费模板须由仓库/管理员出具人工运费报价，无法自动生成低价或零价。"),
  entry("error.FREIGHT_REGION_BLOCKED", "Shipping to the selected destination region is currently blocked or restricted.", "所选收货行政区当前处于禁运或受限状态，请更换地址或申请人工评估。"),
  entry("error.FREIGHT_INCOMPLETE_REGION", "Province-only or non-terminal selection cannot generate an automatic freight quote; select city and district/county.", "仅选到省级或非末级地市时无法自动生成正式发运价，请补全至区/县（或末级地市）。"),
  entry("error.FREIGHT_FX_UNAVAILABLE", "No valid non-expired CNY/USD exchange rate is active; automatic USD conversion failed closed.", "当前无生效中的 CNY/USD 汇率或汇率已过期，系统已按 Fail-Closed 拦截自动折算。"),
  entry("error.FREIGHT_MISSING_DIMENSIONS", "Parcel dimensions (L/W/H cm or volume m³) are required for this volumetric billing mode.", "当前体积重或直接方数计费模板必须提供完整长/宽/高（cm）或体积（m³），禁止未知尺寸零价放行。"),
  entry("error.FREIGHT_MISSING_WEIGHT", "Parcel weight is required for weight-based billing.", "当前按重量计费模板必须提供有效实重（kg 或 g）。"),
  entry("error.FREIGHT_PARCEL_OVER_LIMIT", "Parcel weight, volume, or edge dimension exceeds template limits; manual quoting is required.", "包裹重量、体积或单边尺寸超出当前模板上限，请转人工核价。"),
  entry("error.FREIGHT_PICKUP_UNSUPPORTED", "Door-to-door pickup is not enabled on this freight rate template.", "当前运费模板未启用“支持上门取件（Pickup）”，不可勾选取件。"),
  entry("error.FREIGHT_SELF_PICKUP_UNSUPPORTED", "Self-pickup discount is not enabled on this freight rate template.", "当前运费模板未启用“支持自提（Self-Pickup）”，不可勾选自提。"),
  entry("error.FREIGHT_ZONE_CONFLICT", "Overlapping delivery zone rules with equal priority conflict for this destination.", "当前目的地命中多个同级等优先级的冲突区域组，请管理员调整区域组优先级或明确覆盖规则。"),

  // Wave 49 Early Wireless Capture Tech Verification Error Codes
  entry("error.CAPTURE_CANVAS_FALLBACK_FORBIDDEN", "Canvas preview screenshots cannot replace HD camera sensor originals; mark capability failed.", "禁止将 Canvas 取景截图冒充相机传感器高清原图通过验证，请标记为能力未达标（failed_capability）以触发必要原生分支。"),
  entry("error.CAPTURE_LOCALSTORAGE_FORBIDDEN", "localStorage cannot persist raw photo/video originals; require OPFS, IndexedDB, or native sandbox.", "禁止使用 localStorage 持久化原始照片/视频，请改用 OPFS、IndexedDB 或原生沙盒存储。"),
  entry("error.CAPTURE_REAL_HARDWARE_REQUIRED", "Real physical devices on non-lab warehouse Wi-Fi are required to sign off passed_real_hardware.", "签收 passed_real_hardware 必须具备真实物理 iPhone/Android/PC 与非隔离实验室网络证据。"),
  entry("error.CAPTURE_PROBE_ISOLATION_VIOLATION", "Capture verification probes must stay isolated under evidence_purpose='device_test' with zero customer links.", "摄影技术验证探针必须严格隔离为 device_test 用途，严禁绑定任何真实客户订单或实物证据。"),
  entry("error.CAPTURE_DECISION_HARDWARE_INCOMPLETE", "Real-hardware route sign-off requires verified iOS, Android, and PC runs.", "正式技术路线拍板须先具备真实物理 iPhone、Android 与 PC 三端实测通过记录。"),
  entry("error.CAPTURE_TRACK_RUN_MISMATCH", "Selected iOS/Android track does not match the hardware platform verified in the referenced probe run.", "所选 iOS/Android 网页或原生路线与引用实测运行记录的设备平台类型不匹配。"),
  entry("error.CAPTURE_CAPABILITY_INCOMPLETE", "A passing capture probe requires verified camera permissions, HD still capture, local persistence, direct upload, frozen late-upload, and reconnect recovery.", "通过验证的摄影探针必须完整满足相机权限、真高清静态拍摄、本地持久化、直传对象存储、冻结上下文恢复及断线重连。"),

  // Wave 50 Wireless Capture Three-Channel Protocol Error Codes
  entry("error.PAIRING_CHALLENGE_EXPIRED", "This wireless capture pairing QR or manual code has expired. Issue a new challenge on the PC station.", "无线摄影配对二维码或手动配对码已过期，请在 PC 工位重新签发一次配对挑战。"),
  entry("error.PAIRING_CHALLENGE_REPLAYED", "This pairing challenge has already been used or cancelled; single-use tokens cannot be replayed.", "该配对挑战已使用或已作废，一次性配对凭据严禁重放复用。"),
  entry("error.PAIRING_CHALLENGE_LOCKED", "Pairing challenge locked after too many invalid attempts.", "配对挑战连续校验失败次数超限已被锁定，请在 PC 端重新生成配对码。"),
  entry("error.DEVICE_REVOKED_OR_STALE_GENERATION", "Capture device authorization was revoked, superseded, or expired; re-pair with explicit approval.", "该摄影设备授权已撤销、世代过期或租约失效，旧会话已阻断，请重新核准配对。"),
  entry("error.DEVICE_LEASE_CONFLICT", "This camera is actively controlled by another operator session; request handover or authorized supervisor takeover.", "该机位当前正由其他员工控制租约占用，请发起正常交接或由主管执行授权接管。"),
  entry("error.COMMAND_ALREADY_CAPTURED", "Shutter or video recording already captured an original file; select, retake, or quarantine it rather than silent cancellation.", "快门或录像已实际生成原件，系统禁止静默取消，请按证据选用、重拍或隔离处理。"),
  entry("error.DEVICE_STORAGE_LOW", "Device available storage is below the safe minimum; upload queued originals or free verified space before new captures.", "设备可用存储空间已低于安全阈值，请先完成待传队列上传或释放已核验副本后再继续拍摄。"),
  entry("error.CLEANUP_NOT_VERIFIED", "Local device original cannot be deleted until server storage verification and SHA-256 checksum match succeed.", "服务端对象存储与 SHA-256 校验全部就绪前，严禁删除手机本地未确认的原件副本。"),
  entry("error.NATIVE_RELEASE_UNSIGNED", "Unsigned native Capture builds cannot be activated or restored for warehouse distribution.", "未完成代码签名指纹与证书登记的轻量原生 Capture 版本严禁激活发布或作为回滚目标。"),
  entry("error.NATIVE_PRIVACY_SCOPE_VIOLATION", "Native Capture manifests may only request camera (and opt-in mic), strictly barring full photo library, contacts, or location permissions.", "轻量原生摄影组件仅可申请相机及按需麦克风权限，严禁请求完整相册读取、通讯录或定位等非业务权限。"),

  // Wave 51 Embedded PC Multi-Phone Capture Console Error Codes
  entry("error.CAPTURE_COUNTDOWN_INVALID", "Shutter countdown delay must be 0, 3, 5, 10, or 15 seconds.", "鼠标快门延时仅支持 0、3、5、10 或 15 秒预设值。"),
  entry("error.CAPTURE_BURST_ALREADY_RUNNING", "This camera already has a bounded burst sequence running; wait or stop it before starting another.", "当前机位正在执行有限连拍序列，请等待完成或先点击停止后再发起。"),
  entry("error.CAPTURE_VIDEO_ALREADY_RECORDING", "Stop the active video recording on this camera before starting a new video recording.", "当前机位仍在持续录像中，请先停止当前录像再开启下一段录制。"),
  entry("error.CAMERA_CAPABILITY_UNSUPPORTED", "Connected device hardware/browser does not support this camera adjustment or optical zoom claim.", "当前已连接机位设备或浏览器不支持该硬件控制参数，严禁将数字缩放冒充光学倍率。"),
  entry("error.GALLERY_IMPORT_INVALID_STATE", "This phone gallery selection request cannot transition from its current terminal or mismatched state.", "该手机授权相册导入请求当前已结束或状态不匹配，无法执行此状态流转。"),
  // Wave 52 Non-Destructive Evidence Photo Editor & Defect Error Codes
  entry("error.PHOTO_RETOUCH_FORBIDDEN", "Beauty, stain removal, airbrush, or color-altering filters are strictly forbidden on QC inspection photos.", "质检证据图严禁使用美颜、去污、AI 涂抹消除瑕疵或改变商品实际颜色/白平衡的操作。"),
  entry("error.EVIDENCE_ITEM_MISMATCH", "This photo belongs to a different physical item and cannot be attached to this defect or task.", "该证据照片归属其他实物样品，严禁跨实物错误复用至本缺陷或任务。"),
  entry("error.PHOTO_EDIT_VERSION_FROZEN", "This annotated photo version is already frozen by QA/report approval; save changes as a new version instead.", "该标注图版本已随 QA 或正式报告冻结不可篡改，如需修改请另存为新版本。"),
  entry("error.PHOTO_EDIT_NOT_RENDERABLE", "This edit version cannot be rendered or approved from its current state.", "当前编辑版本所处状态不允许直接渲染合成或执行 QA 审批/退回操作。"),
  entry("error.PHOTO_EDIT_INVALID_COORDS", "Normalized crop, redaction, or vector annotation coordinates must remain within [0, 1].", "标准化裁剪框、隐私遮挡区域或矢量标注坐标越界，必须位于 [0, 1] 原图坐标系内。"),
  entry("error.PHOTO_EDIT_QA_SOD_VIOLATION", "Independent QA cannot approve, freeze, or return an annotated photo edited by the same staff member.", "独立 QA 审阅人不得对本人编辑标注的证据图执行退回或冻结签收（SoD 职责分离）。"),
  entry("error.PHOTO_RENDER_FAILED", "Annotated derivative image rendering failed while original evidence remained intact; retry when ready.", "标注派生图渲染或上传失败，原始证据图及哈希完整未受损，可安全重试生成。"),
  // Wave 53 Report Facts, Language Variants & Idempotent Render Contract Error Codes
  entry("error.REPORT_FACTS_INCOMPLETE", "Required inspection tasks, frozen facts, or QA approval are incomplete for this report action.", "当前报告操作所需的质检任务、冻结事实版本或独立 QA 审批尚未齐备。"),
  entry("error.REPORT_LOCALE_ALREADY_EXISTS", "This language variant already exists on the current frozen fact version.", "当前冻结事实版本已存在该语言变体，请勿重复申请。"),
  entry("error.REPORT_VARIANT_TRANSLATION_BLOCKED", "Resolve all missing translation blockers for this language variant before queueing rendering.", "该语言变体仍有未完成的翻译阻断项，补齐译文前不可提交渲染。"),
  entry("error.REPORT_VARIANT_IMMUTABLE", "Published or superseded report language variants are immutable.", "已发布或已被替代的报告语言变体不可修改或重复渲染。"),
  entry("error.REPORT_VARIANT_QA_SOD_VIOLATION", "Independent QA cannot review a report language variant requested by the same staff member.", "独立 QA 审阅人不得复核由本人发起生成的报告语言变体（SoD 职责分离）。"),
  entry("error.REPORT_RENDER_JOB_ACTIVE", "A render job is already active or leased by another worker for this variant.", "该语言变体已有正在执行或已被其他工作节点认领的渲染任务。"),
  entry("error.REPORT_RENDER_JOB_TERMINAL", "Terminal render jobs (succeeded, failed, or cancelled) are immutable.", "已进入终态（成功、失败或已取消）的渲染任务记录不可修改。"),
  entry("error.REPORT_BATCH_SCOPE_MISMATCH", "Specified compiled task batch or service group does not match the order line and organization scope.", "指定的编译任务批次或服务组与目标订单行及所属客户组织不匹配。"),
  entry("error.REPORT_TEMPLATE_EXISTS", "A report template with this code already exists.", "该编码的报告模板已存在。"),
  entry("error.REPORT_TEMPLATE_ARCHIVED", "Archived report templates cannot be modified or accept new draft versions.", "已归档的报告模板不可修改或创建新草稿版本。"),
  entry("error.REPORT_TEMPLATE_UNSAFE_CONTENT", "Report template configuration cannot contain scripts, event handlers, or raw SQL.", "报告模板配置禁止包含脚本、事件处理器或原始 SQL。"),
  entry("error.REPORT_TEMPLATE_DUPLICATE_SECTION", "Report template cannot contain duplicate section keys.", "报告模板中存在重复的章节标识。"),
  entry("error.REPORT_TEMPLATE_LOCALE_COPY_MISSING", "Report template is missing required copy for one or more selected locales.", "报告模板缺少所选语种的必需双语文案，无法保存或发布。"),
  entry("error.REPORT_TEMPLATE_INVALID_STATE", "This report template version is not in a valid state for the requested action.", "该报告模板版本当前状态不允许执行此操作。"),
  entry("error.REPORT_TEMPLATE_SOD_VIOLATION", "Independent reviewer required: author or submitter cannot publish their own report template version.", "需独立审核人发布：模板起草人或提审人不可自行批准发布（SoD 职责分离）。"),
  entry("error.REPORT_TEMPLATE_NOT_PUBLISHED", "No published report template is available for this report type.", "当前报告类型尚无已发布的可用模板。"),
  entry("error.REPORT_TEMPLATE_MANDATORY_SECTION_LOCKED", "Mandatory compliance, scope, defect, and evidence sections cannot be disabled or hidden.", "强制保护章节（识别信息、边界/未检声明、缺陷清单、证据索引及签发声明）不可禁用或条件隐藏。"),
  entry("error.REPORT_MEASUREMENT_UNIT_MISMATCH", "Recorded measurement unit is incompatible with the customer tolerance or comparison unit.", "实测计量单位与客户公差或对比基准单位不兼容，禁止直接跨单位相减。"),
  // Wave 55 Independent QA Workbench & Atomic Multi-Locale Report Publish Error Codes
  entry("error.REPORT_FACT_VERSION_STALE", "This frozen report fact version has been superseded; reload the latest revision before reviewing or publishing.", "该报告冻结事实版本已被新版替代，请加载最新事实版本后再执行复核或发布。"),
  entry("error.REPORT_TRANSLATION_BLOCKERS_OPEN", "Resolve all missing translation blockers on this language variant before QA approval.", "该语言变体仍存在未解决的翻译阻断项，补齐并完成译文审核前禁止通过 QA。"),
  entry("error.REPORT_QA_RETURNS_OPEN", "All targeted QA return items for this report scope must be resolved before approval or release.", "当前报告或语种范围仍有未关闭的 QA 定向退回项，完成整改前禁止审批或发布。"),
  entry("error.REPORT_QA_DRIFT_DETECTED", "Report facts, translations, template configuration, or candidate artifact hash drifted after rendering or QA approval; re-render and re-approve.", "检测到候选渲染或 QA 审批后事实、译文、模板配置或产物哈希发生漂移，已阻断发布并须重新渲染复核。"),
  entry("error.REPORT_LOCALE_QA_INCOMPLETE", "All required delivery locales and their candidate PDF/online artifacts must complete independent QA before release.", "订单所选交付语种集合中仍有语言或候选文件尚未完成独立 QA 审批，禁止部分通过替代整批发布或提前启动免费仓储。"),
  entry("error.REPORT_PUBLISH_STORAGE_VERIFY_FAILED", "Candidate artifact failed object storage existence, byte signature, or SHA-256 verification; publish was safely aborted without state change.", "正式发布前对象存储文件存在性、PDF 文件头或 SHA-256 哈希核验失败，系统已阻断提交并保持订单与免费仓储状态未变更。"),
  entry("error.REPORT_COMPLETENESS_BLOCKED", "Resolve open inspection workbench exceptions or blocking flags before one-click report generation.", "请先关闭未解决的质检工作台异常或订单阻断项，再一键生成并提交候选报告。"),
  entry("error.REPORT_QA_RETURN_NOT_OPEN", "This targeted QA return item is not in an actionable state for resolution or QA verification.", "该 QA 定向退回项当前状态不允许执行此补正或验证操作。"),
  // Wave 56 Customer Report Center, Controlled Sharing, Verification & Public Samples Error Codes
  entry("error.REPORT_PUBLISHED_VARIANT_NOT_FOUND", "The requested published report format or language variant is not available yet.", "尚未找到所请求的已发布报告文件或对应语言版本。"),
  entry("error.REPORT_LOCALE_ALREADY_DELIVERED", "This language variant has already been published on the current report version.", "当前报告版本已交付该语言版本，无需重复申请。"),
  entry("error.REPORT_LOCALE_REQUEST_ALREADY_OPEN", "A supplemental language request for this report and locale is already in progress.", "该报告的此语言补充申请已提交且正在处理中，请勿重复提交。"),
  entry("error.REPORT_SHARE_UNAVAILABLE", "This shared report link is invalid, expired, or has been revoked.", "该共享报告链接无效、已过期或已被客户撤销。"),
  entry("error.REPORT_SHARE_ALREADY_REVOKED", "This shared report link has already been revoked.", "该共享报告链接已被撤销，无法重复操作。"),
  // Wave 57 Ordinary Storage Obligations & Automated Custody Clocks Error Codes
  entry("error.STORAGE_POLICY_RATE_INVERSION", "Carton tier rates must increase monotonically from small to large to avoid pricing inversions.", "纸箱日费率须保持小箱 ≤ 中箱 ≤ 大箱递增，禁止出现定价倒挂。"),
  entry("error.STORAGE_POLICY_INVALID_STATE", "This storage policy version state does not permit the requested action.", "该仓储政策版本当前状态不允许执行此操作。"),
  entry("error.STORAGE_POLICY_SOD_VIOLATION", "Independent approver required: creator or submitter cannot publish their own storage policy version.", "需独立审核人发布：仓储政策创建人或提审人不得自行批准发布（SoD 职责分离）。"),
  entry("error.STORAGE_UNKNOWN_OWNER_BILLING_FORBIDDEN", "Cannot start a customer storage or waiting billing clock for an unclaimed item without an owning account.", "未知归属或未认领实物禁止启动客户等待或超期计费计时器。"),
  entry("error.STORAGE_CLOCK_INVALID_STATE", "This storage custody clock state does not permit the requested transition.", "该实物仓储计时器当前状态不允许执行此状态变更。"),
  entry("error.STORAGE_CLOCK_ALREADY_ACTIVE", "An active ordinary storage clock already exists for this warehouse item.", "该库内实物已存在运行中的普通仓储计时器，禁止重复开账计时。"),
  entry("error.STORAGE_VOLUME_MEASUREMENT_REQUIRED", "Measured storage volume in cubic meters (> 0) is required before enabling per-volume billing.", "切换按实际占用体积计费前，必须录入大于 0 的实测体积（m³），禁止盲目估算。"),
  entry("error.STORAGE_WAIVER_EXCEEDS_OUTSTANDING", "Requested waiver or reversal amount exceeds remaining outstanding storage charges.", "减免或冲销金额不得超过当前尚未结清的累计超期仓储费用余额。"),
  // Wave 58 Unified Receivables, Secondary Billing Engine & Original-Merchant Reconciliation Error Codes
  entry("error.REWORK_CHARGE_FORBIDDEN", "Platform rework or defect remediation obligations cannot bill the customer.", "平台责任返工、重拍或纠错义务严禁向客户收取正数费用。"),
  entry("error.OBLIGATION_ALREADY_BILLED", "This receivable obligation is already attached to an active billing statement.", "该独立应收义务已纳入生效中的账单，请勿重复并单收费。"),
  entry("error.STATEMENT_NOT_PAYABLE", "This billing statement state does not allow checkout or payment confirmation.", "当前账单状态不允许发起结算、支付或核准操作。"),
  entry("error.STATEMENT_EXPIRED", "This billing statement has expired; request a fresh billing statement before paying.", "该二次账单报价已超过有效期，请先重新生成有效账单后再付款。"),
  entry("error.ORIGINAL_MERCHANT_REQUIRED", "Refunds must route strictly through the exact original payment merchant account instance.", "退款必须严格原路退回原收款商户账户实例，严禁跨主体或跨商户账号窜退。"),
  entry("error.REFUND_EXCEEDS_PAID", "Requested refund exceeds the remaining paid refundable balance.", "申请退款金额超出该笔实收款项及对应明细的剩余可退余额。"),
  entry("error.PAYMENT_NOT_SERVER_CONFIRMED", "Only server-verified provider webhooks or dual-control finance verification can settle obligations.", "仅限服务端渠道回调或财务双人核销可确认到账解锁，前端回跳不可冒充已付款。"),
  entry("error.CONCURRENT_DOUBLE_PAYMENT_DETECTED", "A competing payment attempt is already processing or settled for this statement.", "检测到同一账单存在并发处理中或已到账的支付尝试，系统已阻断双付并转入财务对账。"),
  entry("error.UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH", "Unpaid required receivable obligations block outbound dispatch without payment or formal authorization.", "存在尚未结清且未获正式免费/豁免授权的必需应收义务，严禁放行出库交接。"),
  // Wave 59 Signed No-Login Payment Links & Stop-Reminder Error Codes
  entry("error.PAYMENT_LINK_INVALID", "This payment link signature is invalid or corrupted. Sign in to view your billing statement.", "付款链接签名无效或已被篡改，请登录账号后查看最新账单。"),
  entry("error.PAYMENT_LINK_EXPIRED", "This payment link or billing statement has expired. Sign in to request a fresh statement.", "该付款链接或账单报价已超过有效期，请登录后重新生成有效账单。"),
  entry("error.PAYMENT_LINK_REVOKED", "This payment link has been revoked and can no longer be used for payment.", "该付款链接已被撤销，无法继续用于发起支付。"),
  entry("error.PAYMENT_LINK_SUPERSEDED", "A newer payment link or statement version has replaced this link.", "已生成更新版本的账单或付款链接，当前旧链接已自动作废。"),
  entry("error.PAYMENT_LINK_ALREADY_PAID", "This billing statement has already been paid. No additional payment is needed.", "该账单已完成付款，无需重复支付。"),
  entry("error.PAYMENT_LINK_NOT_PAYABLE", "This payment link is currently frozen or unavailable for checkout.", "当前账单处于冻结、争议或不可支付状态，暂无法通过该链接付款。"),
  entry("error.REPORT_CORRECTION_SOD_VIOLATION", "The reviewer approving a report revocation cannot be the same staff member who opened the correction case.", "批准报告撤销的复核人员不可与发起该纠偏工单的操作员为同一人（SoD）。"),
  entry("error.REPORT_ALREADY_REVOKED", "This report release has already been revoked.", "该版质检报告已撤销作废，不可重复撤销。"),
  entry("error.REPORT_RELEASE_REVOKED", "This report release has been revoked due to post-publish quality correction and can no longer be viewed or downloaded.", "该版质检报告因发布后质量纠偏已撤销作废，线上查看与分享链接已停止提供。"),
  entry("error.REPORT_RELEASE_UNDER_REVISION", "Sharing is temporarily paused while this report release is under post-publish correction review.", "该版质检报告正在发布后纠偏复核中，线上分享功能已暂时冻结。"),
  entry("error.REINSPECTION_BLOCKED_OUTBOUND", "Physical re-inspection is blocked because all commissioned items have already left warehouse custody.", "涉事样品已全部出库离开本仓托管，无法在仓内执行物理复检。"),
  entry("error.BENCHMARK_FROZEN_BY_CORRECTION", "This golden sample benchmark is frozen while an open report correction is under review.", "该标杆件基准当前处于质检报告纠偏冻结状态，暂不可调出用于横向比对。"),
  entry("error.DISPATCH_CHANNEL_DISABLED", "This outbound dispatch channel is currently disabled for the selected warehouse.", "所选仓库当前未开启该出库寄送方式，暂无法受理此类发运申请。"),
  entry("error.CROSS_ORG_CONSOLIDATION_FORBIDDEN", "Items from different customer accounts cannot be consolidated or dispatched together.", "不同客户名下的实物严禁跨客户合并装箱发运。"),
  entry("error.ITEM_ALREADY_LOCKED_FOR_DISPATCH", "One or more selected items are already locked in another active dispatch batch or carton.", "所选实物中存在已被其他出库单或包裹锁定的项目，不可重复拣货出库。"),
  entry("error.ITEM_FROZEN_OR_BLOCKED", "One or more selected items are frozen, quarantined, held by a golden benchmark, or under an active order block.", "所选实物处于隔离、冻结、订单拦截、争议或确认样锁定状态，暂不可申请出库。"),
  entry("error.MIS_PICK_ITEM_MISMATCH", "Scanned item does not belong to the authorized pick list for this packing job.", "扫码实物不在本合箱打包任务的授权拣货清单内，请重新核对库位与样品码。"),
  entry("error.PACKING_INCOMPLETE", "All authorized items must be packed and sealed into weighed cartons before issuing a formal freight quote.", "全部授权出库实物须完成分箱封箱并确认实测重量尺寸后，方可生成正式运费报价。"),
  entry("error.PACK_MEASUREMENTS_REQUIRED", "Confirmed positive actual weight and outer carton dimensions are required.", "必须录入实测正数重量及完整外箱长宽高尺寸。"),
  entry("error.DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID", "Cannot reopen or repack while payment for this quote is processing, settled, or disputed.", "当前运费账单正在支付处理、已完成实付或处于争议中，不可直接改箱或重包作废。"),
  entry("error.PRE_REPORT_EXIT_INVALID", "Items without a published report require an authorized pre-report exit reason.", "尚无有效正式质检报告的样品须具备合法的报告前退出理由方可执行受控退回或转寄。"),
  entry("error.COMPARISON_ASSESSMENT_REQUIRED", "Save a comparability assessment before freezing or publishing Sample Comparison facts.", "冻结或发布横向比较报告前须先保存同条件可比性评估。"),
  entry("error.COMPARISON_NOT_COMPARABLE", "This comparison group is blocked or lacks confirmed same-condition comparability.", "该比较组已被判定为不可比或未确认同条件可比，禁止通过。"),
  entry("error.COMPARISON_SIZE_VARIANCE_UNNOTED", "Differing sample sizes require explicit natural-size-variance notation before comparison approval.", "跨尺码对比须显式标注自然尺差不判缺陷后方可通过。"),
  entry("error.COMPARISON_EVIDENCE_REQUIRED", "Sample Comparison QA approval and publishing require at least one multi-member side-by-side photo evidence record.", "横向比较报告在独立 QA 与发布前至少须具备一条同框对比照片证据。"),
  entry("error.AUTO_RENEW_FORBIDDEN", "Golden Sample custody contracts forbid automatic renewal; select an explicit 30, 90, 180, or 365-day term.", "确认样独立保管合同严禁自动续费，请由客户显式选择 30/90/180/365 天周期。"),
  entry("error.BENCHMARK_NOT_CONTRACTABLE", "Golden Sample benchmark must be QA-approved and vault-sealed before selecting or renewing a custody contract.", "确认样基准须先完成独立 QA 与专柜铅封后，才可选定或续签独立保管合同。"),
  entry("error.CONTRACT_PAYMENT_IN_PROGRESS", "Cannot replace or cancel this custody contract while its billing statement or payment intent is processing or settled.", "当前保管合同账单正在支付处理、已完成实付或存在争议，不可直接取消或覆盖。"),
  entry("error.BENCHMARK_ALREADY_EXISTS", "This physical item already has an active Golden Sample benchmark lifecycle.", "该实物已关联在有效期或流程中的确认样基准生命周期，禁止重复建档。"),
  entry("error.INVALID_POLICY_STATE", "Only draft or submitted Golden Sample custody policies can be published.", "仅草稿或待审状态的确认样保管政策版本允许执行正式发布。"),
  entry("error.GOLDEN_BENCHMARK_REQUIRED", "Golden Sample Matching reports require at least one locked verified Golden Sample benchmark.", "确认样匹配对照报告至少须关联并锁定一份经核验的有效确认样基准。"),
  entry("error.UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH", "Newly accrued or unsettled item or batch obligations block outbound handover until settled or legally waived.", "待交接实物或批次存在新增未清偿或未豁免应收义务，须结清后方可放行出库。"),
  entry("error.OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH", "Unbilled overdue ordinary storage fee accruals must be materialized and settled or legally waived before handover.", "待出库实物存在尚未出账的超期普通仓储计提费用，须生成应收并结清或合法豁免后方可出库。"),
  entry("error.DISPUTED_OBLIGATION_BLOCKS_DISPATCH", "A linked payment dispute blocks outbound handover until finance resolves the dispute.", "关联账单正处于支付争议冻结中，财务核实结案前禁止出库放行。"),
  entry("error.REFUNDED_OBLIGATION_BLOCKS_DISPATCH", "Refunded or partially refunded billing obligations relock outbound dispatch and require re-quoting or repayment.", "关联账单已发生退款或部分退款，系统已重新锁定出库批次，须重新核验计价并结算后方可交接。"),
  entry("error.STALE_PACK_QUOTE_SUPERSEDED", "This billing statement references a packing quote superseded by repack or address change; generate a fresh statement.", "该账单关联的打包正式报价已因重包或改址作废，请基于最新打包结果重新生成账单后支付。"),
  entry("error.PACKING_OR_QUOTE_NOT_READY", "Pick-pack job must have sealed cartons and an active formal quote before outbound release verification.", "拣货合箱任务须完成实重实尺封箱并具备有效正式报价后，方可校验出库解锁资格。"),
];

const MESSAGE_MAP = new Map<string, FixedResourceEntry>(
  FIXED_I18N_RESOURCES.map((item) => [item.key, item]),
);

export function t(
  locale: EnabledLocale,
  key: string,
  params?: Record<string, string | number>,
): string {
  const rec = MESSAGE_MAP.get(key);
  let template = rec?.values[locale] ?? rec?.values["en-US"] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
}

export function localizeErrorCode(
  code: string | null | undefined,
  locale: EnabledLocale,
  fallback?: string,
): string {
  if (code) {
    const k = `error.${code}`;
    if (MESSAGE_MAP.has(k)) {
      return t(locale, k);
    }
  }
  return fallback || t(locale, "error.SERVER_ERROR");
}

/**
 * Formats an authoritative monetary amount in its stored currency without converting exchange rates (§53.2).
 */
export function formatCurrencyFact(
  amountCents: number,
  currency: string,
  locale: EnabledLocale,
): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountCents / 100);
}

export function formatDateTimeLocalized(
  input: string | Date,
  locale: EnabledLocale,
  timeZone = "UTC",
): string {
  const date = typeof input === "string" ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return String(input);
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(date);
}
