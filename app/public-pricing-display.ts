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
