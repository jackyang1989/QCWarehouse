const knownCurrencies = new Set(typeof Intl.supportedValuesOf === "function"
  ? Intl.supportedValuesOf("currency") : ["USD", "CNY", "EUR", "GBP", "JPY", "HKD"]);

export function formatAiBillingMinor(
  raw: unknown,
  rawCurrency: unknown,
  copy: (english: string, chinese: string) => string,
) {
  const currency = typeof rawCurrency === "string" ? rawCurrency : "";
  if (!knownCurrencies.has(currency) || (typeof raw !== "number" && (typeof raw !== "string" || !/^[0-9]+$/.test(raw)))) return "—";
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 0) return "—";
  const locale = copy("en-US", "zh-CN");
  const formatter = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "code" });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const units = new Intl.NumberFormat(locale).format(amount);
  const scale = 10n ** BigInt(digits);
  const minor = BigInt(amount);
  const major = formatter.formatToParts(minor / scale).map(part => part.type === "fraction"
    ? String(minor % scale).padStart(digits, "0") : part.value).join("");
  if (currency === "USD") return major + " (" + units + copy(" US cents)", " 美分)");
  return major + " (" + units + copy(" minor units)", " 最小币种单位)");
}
