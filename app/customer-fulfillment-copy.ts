import { localizeErrorCode } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";

type Labels = Record<string, readonly [zh: string, en: string]>;

const handling: Labels = {
  received: ["已收货", "Received"], stored: ["在库保管", "In storage"], outbound: ["已出库", "Outbound"],
  dispatched: ["已发运", "Dispatched"], disposed: ["已处置", "Disposed"],
  return_to_seller: ["退回卖家", "Return to seller"], to_forwarder: ["寄往集运仓", "Send to freight forwarder"],
  to_domestic_address: ["寄往境内地址", "Send to a domestic address"], retain: ["延长仓储", "Extend storage"],
  reserve_reference: ["留作参考样", "Reserve as reference sample"],
  stocktake: ["仓库盘点中", "Warehouse inventory check in progress"],
  incident: ["仓库异常核查中", "Warehouse incident under review"],
  quarantine: ["仓库核验中，暂不可操作", "Item held for warehouse verification"],
  open: ["待确认", "Open"], accepted: ["已接受", "Accepted"], processing: ["付款确认中", "Processing"],
  paid: ["已结清", "Settled"], expired: ["已过期", "Expired"], inactive: ["已失效", "Inactive"],
};

const tracking: Labels = {
  unknown: ["暂无物流状态", "Status unknown"], in_transit: ["运输中", "In transit"], picked_up: ["已揽收", "Picked up"],
  out_for_delivery: ["派送中", "Out for delivery"], delivered: ["已送达", "Delivered"], exception: ["物流异常", "Delivery exception"],
  returning: ["退回中", "Returning"], returned: ["已退回", "Returned"], forwarded: ["已转寄", "Forwarded"],
  shipped: ["已发运", "Shipped"], pending: ["待同步", "Pending"], active: ["同步中", "Active"],
  stopped: ["已停止同步", "Stopped"], superseded: ["已替换", "Superseded"], no_record: ["暂无记录", "No record"],
  needs_carrier: ["待确认承运商", "Needs carrier"], needs_verification: ["待核验", "Verification needed"],
  provider_error: ["承运商更新失败", "Provider error"], unsupported: ["不支持自动跟踪", "Unsupported"], delayed: ["更新延迟", "Delayed"],
};

const obligations: Labels = {
  active_orders: ["未结订单", "Open orders"], stored_items: ["在库实物", "Items in custody"],
  package_claims_and_exceptions: ["包裹认领与收货异常", "Parcel claims and receiving issues"],
  golden_sample_custody: ["确认样保管", "Golden Sample custody"],
  outbound_and_in_transit: ["出库与在途包裹", "Outbound and in-transit parcels"],
  unpaid_fees_and_statements: ["待结费用与账单", "Unsettled fees and statements"],
  storage_ledgers_pending_review: ["仓储账目待核对", "Storage records under review"],
  unallocated_receipts: ["待分配到账", "Unallocated receipts"], pending_refunds: ["待处理退款", "Pending refunds"],
  open_disputes: ["支付争议", "Payment disputes"],
  corrections_disposals_and_incidents: ["纠正、处置与异常", "Corrections, disposals and incidents"],
  open_after_sales_tickets: ["未结售后工单", "Open support tickets"], legal_hold: ["法律保全", "Legal hold"],
};

const privacy: Labels = {
  access_export: ["访问与导出", "Access and export"], rectification: ["更正资料", "Rectification"],
  erasure_closure: ["删除数据或关闭账号", "Erasure or closure"], consent_withdrawal: ["撤回同意", "Consent withdrawal"],
  received: ["已收到", "Received"], identity_verification_pending: ["待验证身份", "Identity verification required"],
  investigating: ["核查中", "Under review"], obligations_blocking: ["尚有事项待处理", "Outstanding obligations"],
  approval_pending: ["待审批", "Awaiting approval"], processing: ["处理中", "Processing"], completed: ["已完成", "Completed"],
  partially_retained: ["已部分保留", "Partially retained"], withdrawn: ["已撤回", "Withdrawn"],
  failed_retryable: ["失败，可重试", "Failed, retry available"],
  queued: ["已排队", "Queued"], generating: ["生成中", "Generating"], ready: ["可下载", "Ready"],
  failed: ["生成失败", "Failed"], revoked: ["已撤销", "Revoked"], expired: ["已过期", "Expired"],
};

const errors: Labels = {
  AUTH_REAUTH_REQUIRED: ["请先在账号安全页面重新验证身份。", "Verify your identity again under account security."],
  ACCOUNT_HAS_ACTIVE_OBLIGATIONS: ["还有事项未处理完，请先核对关户条件。", "Check the outstanding obligations before closing your account."],
  BATCH_LOCKED: ["该指令已锁定在发运批次中，请核对批次。", "This instruction is locked. Review the shipping batch."],
  BATCH_MISMATCH: ["所选指令无法合并，请核对寄送方式、地址和卖家退货授权。", "Check that the instructions, delivery details and seller return authorizations match."],
  DISPOSITION_UNAVAILABLE: ["该处置指令当前不可用，请刷新核对。", "This instruction is unavailable. Reload to check its status."],
  ITEM_RESERVED: ["该实物已有安排，请核对处置指令及参考样使用情况。", "Check existing instructions and reference sample use for this item."],
  ITEM_UNAVAILABLE: ["该实物目前无法处置。", "This item is not available for handling."],
  ITEM_IN_INSPECTION: ["请等待当前质检结束。", "Wait for the current inspection to finish."],
  REFERENCE_ALREADY_ACTIVE: ["该实物已用作或正在申请留作参考样。", "This item is already an active or pending reference sample."],
  REFERENCE_RELEASE_REQUIRED: ["寄出前请先解除参考样授权。", "Release the reference sample authorization before shipping."],
  TERMS_CHANGED: ["服务条款有更新，请重新核对。", "Review the updated service terms."],
  DESTINATION_INCOMPLETE: ["请补全收件资料。寄往集运仓时须填写会员号。", "Complete the destination details, including the member code for a forwarder."],
  RETURN_EXPIRED: ["卖家退货期限已过，请先联系卖家。", "The return deadline has passed. Contact the seller."],
};

export function customerFulfillmentCopy(locale: EnabledLocale) {
  const copy = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const name = (labels: Labels, code: string, fallback = copy("待核对", "Under review")) =>
    Object.hasOwn(labels, code) ? copy(...labels[code]) : fallback;
  return {
    copy,
    handling: (code: string) => name(handling, code),
    tracking: (code: string) => name(tracking, code),
    obligation: (code: string) => name(obligations, code, copy("其他待处理事项", "Other outstanding obligation")),
    privacy: (code: string) => name(privacy, code),
    error: (code?: string) => {
      if (!code || code === "NETWORK_ERROR" || code === "SERVER_ERROR") return copy(
        "暂时无法确认操作结果，请先核对最新状态。", "The outcome could not be confirmed. Check the latest status first.");
      return localizeErrorCode(code, locale, name(errors, code, copy(
        "未能完成操作，请核对最新状态或联系支持。", "The action could not be completed. Check the latest status or contact support.")));
    },
  };
}
