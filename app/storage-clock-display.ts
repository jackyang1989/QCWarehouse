import { formatCurrencyFact } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import type { Row } from "./ui";

export function storageClockDisplay(locale: EnabledLocale) {
  const copy = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const pending = copy("待核对", "Under review");
  const reasons = new Map([
    ["waiting_unverified", copy(
      "需核实客户是否单独同意本件的报告前等待规则。核实前不启动这项收费或催缴。",
      "We need to verify separate customer consent to the pre-report waiting terms for this item. No waiting fees or reminders will start before verification.")],
    ["allocation_unverified", copy(
      "财务需核对原计费期间及减免、冲销的归属。历史记录保留，未结金额待核，免费期不会自动延长。",
      "Finance needs to match waivers and reversals to the original billing periods. Past entries remain on record. The balance is under review, with no automatic extension of free storage.")],
    ["rate_unverified", copy(
      "保留原约定的免费期。原费率待核，不按现行费率补算。",
      "The agreed free period is preserved. The original rate is under review. Current rates will not be applied retroactively.")],
    ["terms_unverified", copy(
      "原仓储条款缺失或有冲突。核实前不按现行政策补算。",
      "The original storage terms are missing or inconsistent. Current terms will not be applied retroactively.")],
  ]);
  const kinds = new Map([
    ["customer_waiting", copy("报告前等待", "Pre-report waiting")],
    ["post_report_free", copy("报告后保管", "Post-report storage")],
    ["return_reintake", copy("退回重新入库", "Return to storage")],
  ]);
  const statuses = new Map([
    ["free_active", copy("免费期内", "Free period")],
    ["waiting_free", copy("免费等待期内", "Free waiting period")],
    ["paused_platform", copy("平台暂停计时", "Platform pause")],
    ["overdue_accruing", copy("超期计费中", "Accruing fees")],
    ["paused_manual_quote", copy("暂停待报价", "Awaiting quote")],
    ["dispatched_stopped", copy("已出库停计", "Ended at dispatch")],
    ["cancelled_stopped", copy("计时已取消", "Clock cancelled")],
  ]);
  const modes = new Map([
    ["per_item", copy("按件", "Per item")],
    ["per_carton", copy("按箱", "Per carton")],
    ["per_volume_cbm", copy("按立方米", "Per m³")],
    ["special_manual_quote", copy("人工报价", "Manual quote")],
  ]);
  const money = (cents: unknown, currency: unknown) => {
    if (typeof cents !== "number" || !Number.isSafeInteger(cents)) return pending;
    if (currency !== "USD" && currency !== "CNY") return (cents / 100).toFixed(2) + copy("（币种待核）", " (currency under review)");
    return formatCurrencyFact(cents, currency, locale);
  };

  function clock(row: Row) {
    // A single item may also have a verified post-report clock. Only the affected waiting row has its deadline withheld.
    const waitingReview = row.clock_kind === "customer_waiting" && row.free_until_at == null;
    const stopped = row.status === "dispatched_stopped" || row.status === "cancelled_stopped";
    const unverified = !stopped && (waitingReview || (row.status === "overdue_accruing" &&
      (row.outstanding_cents == null || row.billing_mode === "special_manual_quote")));
    const status = unverified ? pending : statuses.get(row.status) ?? pending;
    const tone = status === pending || row.status === "paused_platform" || row.status === "paused_manual_quote"
      ? "yellow" : row.status === "overdue_accruing" ? "red" : stopped ? "gray" : "blue";
    return {
      kind: kinds.get(row.clock_kind) ?? pending, status, tone,
      mode: modes.get(row.billing_mode) ?? (stopped && !row.billing_mode ? null : pending),
      rate: (cents: unknown) => waitingReview ? pending : stopped && cents == null ? "—"
        : row.billing_mode === "special_manual_quote" ? copy("价格待确认", "Awaiting confirmed pricing") : money(cents, row.currency),
      waitingReview,
    } as const;
  }
  return { copy, pending, clock, money, review: (reason: string) => reasons.get(reason) ?? copy("仓储记录待核对。", "Storage records are under review.") };
}
