import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cookies, headers } from "next/headers";
import { resolveAccountLocalePreferences } from "../../../packages/core/locale-contract";
import { LocaleProvider } from "../../i18n-client";
import { PublicPayClient } from "../../public-pay-client";

export const metadata: Metadata = {
  title: "Secure Payment — QC Warehouse",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function PublicPayPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) notFound();
  const [jar, requestHeaders] = await Promise.all([cookies(), headers()]);
  const { uiLocale } = resolveAccountLocalePreferences({
    surface: "public",
    manualPreference: jar.get("qcw_locale")?.value ?? null,
    acceptLanguageHeader: requestHeaders.get("accept-language"),
  });
  // Keep the signed URL and its query intact when switching languages.
  return <LocaleProvider initialLocale={uiLocale}><PublicPayClient token={token} /></LocaleProvider>;
}
