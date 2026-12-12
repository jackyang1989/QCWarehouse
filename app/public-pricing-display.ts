import type { PriceExample, PriceExamples } from "../packages/core/public-commerce";
import { localizePublicPath, type EnabledLocale } from "../packages/core/locale-contract";

export function priceExampleText(rate:PriceExample | null | undefined, zh:boolean) {
  if (rate === undefined) return zh ? "正在核价…" : "Checking prices…";
  if (!rate) return zh ? "费用暂时无法加载" : "Prices unavailable";
  switch (rate.status) {
    case "paused": return zh ? "暂时停止接收新单" : "New orders paused";
    case "no_products": return zh ? "尚无可选商品类型" : "No product types available";
    case "no_published_pricing": return zh ? "暂无生效价目表" : "No active price book";
    case "configuration_error": return zh ? "价目表状态已变，请刷新" : "Pricing changed. Please refresh.";
    case "unavailable": return zh ? "暂不可线上委托" : "Online ordering unavailable";
    case "manual_quote_required": return zh ? "需补充信息或人工报价" : "Details or a manual quote needed";
  }
  if ((rate.status !== "priced" && rate.status !== "sandbox_priced") ||
    !Number.isSafeInteger(rate.amount_cents) || Number(rate.amount_cents) < 0 || !/^[A-Z]{3}$/.test(rate.currency)) {
    return zh ? "费用暂时无法加载" : "Prices unavailable";
  }
  const amount = new Intl.NumberFormat(zh ? "zh-CN" : "en-US", {style:"currency",currency:rate.currency}).format(rate.amount_cents! / 100);
  const scope = zh ? `${rate.name_zh} × ${rate.quantity}，基础` : `${rate.name_en} × ${rate.quantity}, basic`;
  const label = rate.status==="sandbox_priced" ? (zh ? "演练" : "Sandbox") : (zh ? "示例" : "Example");
  return `${label} · ${scope} · ${amount}`;
}

export function publicEstimateHref(locale:EnabledLocale, service:keyof PriceExamples, example?:PriceExample, product?:string) {
  const params = new URLSearchParams({service,qty:String(example?.quantity ?? (service==="compare"?2:1))});
  const code = product ?? example?.product;
  if (code) params.set("product_type",code);
  return localizePublicPath("/pricing",locale)+"?"+params.toString()+"#pricing-calculator";
}

export type EstimateIntake = "unknown" | "paused" | "preview" | "active";

export function estimateIntake(examples?: PriceExamples | null): EstimateIntake {
  const states = [examples?.inspection?.status, examples?.compare?.status, examples?.reference_match?.status];
  if (states.includes("paused")) return "paused";
  if (states.includes("priced")) return "active";
  if (states.includes("sandbox_priced")) return "preview";
  return "unknown";
}

export function estimateLimitText(examples: PriceExamples | undefined, maximum: unknown, zh: boolean) {
  const intake = estimateIntake(examples);
  if (intake === "paused") return zh ? "暂时停止接收新单" : "New orders paused";
  if (intake === "unknown" || typeof maximum !== "number" || !Number.isSafeInteger(maximum) || maximum < 1) {
    return zh ? "暂无法确认线上数量上限" : "Online quantity limit unavailable";
  }
  if (intake === "preview") return zh ? `演练上限：${maximum} 件，视商品和服务而定` : `Preview limit: ${maximum} items, subject to product and service`;
  return zh ? `上限 ${maximum} 件，视商品、服务和金额而定` : `Up to ${maximum} items, subject to product, service and total`;
}

export function canReviewEstimate(intake: EstimateIntake, estimate?: {
  status: string; total_cents: number | null; can_checkout_online: boolean;
} | null) {
  return !!estimate && Number.isSafeInteger(estimate.total_cents) && Number(estimate.total_cents) >= 0 && (
    (intake === "active" && estimate.status === "priced" && estimate.can_checkout_online === true) ||
    (intake === "preview" && estimate.status === "sandbox_priced")
  );
}

export function comparisonQuantity(intake: EstimateIntake, count: unknown, zh: boolean) {
  if (intake === "paused") return zh ? "暂时停止接收新单" : "New orders paused";
  if (intake === "unknown" || typeof count !== "number" || !Number.isSafeInteger(count) || count < 2) {
    return zh ? "每组至少 2 件，上限待核对" : "At least two per group; limit unconfirmed";
  }
  const range = count === 2 ? "2" : "2–" + count;
  return (intake === "preview" ? (zh ? "演练：" : "Preview: ") : "") +
    (zh ? `每组 ${range} 件同类样品，另受整单限制` : `${range} comparable items per group, subject to order limits`);
}
