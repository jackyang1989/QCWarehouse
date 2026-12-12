export const INQUIRY_TOPICS = [
  { id: "general", inquiryType: "general", labelEn: "General Questions", labelZh: "常规咨询", tag: "GENERAL" },
  { id: "scope", inquiryType: "complex_scope", labelEn: "Inspection Scope & Checkpoints", labelZh: "质检范围与查验要点", tag: "INSPECTION SCOPE" },
  { id: "quote", inquiryType: "over_online_limit", labelEn: "Quantity / Custom Quotation (100+ Items)", labelZh: "大批量/定制报价（100+件）", tag: "CUSTOM QUOTATION" },
  { id: "category", inquiryType: "pre_sales_custom", labelEn: "Category Availability", labelZh: "品类开放咨询", tag: "CATEGORY AVAILABILITY" },
  { id: "existing", labelEn: "Existing Order Support", labelZh: "已有订单支持" },
] as const;

export const PLANNED_INQUIRY_ITEMS = {
  footwear: { name: "Footwear", nameZh: "鞋靴" },
  bags: { name: "Bags & Soft Accessories", nameZh: "箱包与软质配饰" },
  home: { name: "Home & Textile Lifestyle", nameZh: "家居纺织与软装" },
} as const;

type Topic = typeof INQUIRY_TOPICS[number]["id"];
type Query = Pick<URLSearchParams,"getAll">;

// Public contact routes describe an intent, not an order, customer or draft.
// Accept only unambiguous, bounded hints produced by our own entry points.
export function inquiryEntry(query: Query, selection?: Topic) {
  const one = (name: string) => {
    const values = query.getAll(name);
    return values.length === 1 ? values[0] : undefined;
  };
  const requested = selection ?? one("topic");
  const topic = INQUIRY_TOPICS.find(t => t.id === requested) ?? INQUIRY_TOPICS[0];
  const result = new URLSearchParams();
  if (topic.id !== "general") result.set("topic", topic.id);
  const item = topic.id === "category"
    ? Object.values(PLANNED_INQUIRY_ITEMS).find(candidate => candidate.name === one("item"))
    : undefined;
  if (item) result.set("item", item.name);
  if (topic.id === "quote") {
    const qty = one("qty");
    const mode = one("mode");
    if (qty && /^(?:[1-9][0-9]{0,4}|100000)$/.test(qty)) result.set("qty", qty);
    if (mode === "quick" || mode === "advanced") result.set("mode", mode);
  }
  return {
    topic, item,
    quantity: result.get("qty") ?? (topic.id === "quote" ? "120" : "1"),
    search: result.size ? "?" + result : "",
  };
}

export function existingOrderSupportPath(kind?: "staff" | "customer") {
  // /support delegates identity and the post-login return to the protected customer route.
  return kind === "staff" ? null : "/support";
}
