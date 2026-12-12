import type { EnabledLocale } from "../packages/core/locale-contract";

// Only the public sales selection can travel in an estimator URL. Do not pass
// private draft pointers, return targets or caller-specified prices through.
export function estimateEntry(query: Pick<URLSearchParams, "getAll">) {
  const result = new URLSearchParams();
  for (const [name, pattern] of [
    ["service", /^(inspection|compare|reference_match)$/],
    ["product_type", /^[a-z0-9_]{2,80}$/],
    ["qty", /^(?:[1-9][0-9]{0,3}|10000)$/],
    ["mode", /^(quick|advanced)$/],
  ] as const) {
    const values = query.getAll(name);
    if (values.length === 1 && pattern.test(values[0])) result.set(name, values[0]);
  }
  return result;
}

export function estimateRedirect(request: Request, locale: EnabledLocale) {
  const query = estimateEntry(new URL(request.url).searchParams);
  const path = locale === "zh-CN" ? "/zh/pricing" : "/pricing";
  return new Response(null, {
    status: 308,
    headers: {
      Location: path + (query.size ? "?" + query : "") + "#pricing-calculator",
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

// Ephemeral, one navigation only: same tab, opposite language, same public
// selection. Nothing is written to storage, browser history or the URL.
export function createEstimateHandoff<T>() {
  let pending: { locale: EnabledLocale; entry: string; value: T } | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timeout !== undefined) clearTimeout(timeout);
    timeout = undefined;
    pending = undefined;
  };
  return {
    stage(locale: EnabledLocale, entry: string, value: T) {
      clear();
      pending = { locale, entry, value };
      timeout = setTimeout(clear, 30_000);
    },
    take(locale: EnabledLocale, entry: string): T | undefined {
      const candidate = pending;
      clear();
      if (candidate?.locale === locale && candidate.entry === entry) return candidate.value;
    },
  };
}
