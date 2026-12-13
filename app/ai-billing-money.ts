export function formatAiBillingMinor(
  raw: unknown,
  rawCurrency: unknown,
  copy: (english: string, chinese: string) => string,
) {
  const currency = typeof rawCurrency === "string" ? rawCurrency : "";
  if (!/^[A-Z]{3}$/.test(currency) || (typeof raw !== "number" && (typeof raw !== "string" || !/^[0-9]+$/.test(raw)))) return "—";
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 0) return "—";
  const locale = copy("en-US", "zh-CN");
  const formatter = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "code" });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const units = new Intl.NumberFormat(locale).format(amount);
  const scale = 10 ** digits;
  if (currency === "USD") return formatter.format(amount / scale) + " (" + units + copy(" US cents)", " 美分)");
  return formatter.format(amount / scale) + " (" + units + copy(" minor units)", " 最小币种单位)");
}
