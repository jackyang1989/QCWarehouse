import { cookies, headers } from "next/headers";
import type { ReactNode } from "react";
import { resolveAccountLocalePreferences } from "../packages/core/locale-contract";
import { LocaleProvider, WorkspaceLanguageSwitcher } from "./i18n-client";

// These private-by-link routes are not localized marketing routes. Switching
// the interface must not rewrite the token, report code or selected PDF.
export async function ReportPublicFrame({ children }: { children: ReactNode }) {
  const [jar, requestHeaders] = await Promise.all([cookies(), headers()]);
  const { uiLocale } = resolveAccountLocalePreferences({
    surface: "public",
    manualPreference: jar.get("qcw_locale")?.value ?? null,
    acceptLanguageHeader: requestHeaders.get("accept-language"),
  });
  return <LocaleProvider initialLocale={uiLocale}>
    <div className="shell public-shell">
      <div className="row between flexwrap">
        <strong>QC Warehouse</strong>
        <WorkspaceLanguageSwitcher />
      </div>
      {children}
    </div>
  </LocaleProvider>;
}
