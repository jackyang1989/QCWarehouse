"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { t } from "../packages/core/i18n/messages";
import { localizePublicPath, type EnabledLocale } from "../packages/core/locale-contract";
import { request } from "./ui";
import { resolvePortalRoute } from "../packages/core/portal-routes";
import { inquiryEntry } from "./public-inquiry-entry";

import { LocaleContext, useLocale } from "./locale-context";
export { useLocale } from "./locale-context";

export function LocaleProvider({
  initialLocale,
  authenticated = false,
  children,
}: {
  initialLocale: EnabledLocale;
  authenticated?: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const [locale, setLocale] = useState<EnabledLocale>(initialLocale);
  const [saving, setSaving] = useState(false);
  const [switchError, setSwitchError] = useState(false);

  useEffect(() => {
    setLocale(initialLocale);
  }, [initialLocale]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  async function switchLocale(
    next: EnabledLocale,
    options?: { publicRoutePath?: string },
  ) {
    if (next === locale && !options?.publicRoutePath) return;
    setSaving(true);
    setSwitchError(false);
    try {
      if (authenticated) {
        await request("/me/locale-preferences", "PATCH", { ui_locale: next });
      } else {
        await request("/public/locale", "POST", { locale: next });
      }
      setLocale(next);
      if (options?.publicRoutePath) {
        const { pathname, search, hash } = window.location;
        const target = localizePublicPath(options.publicRoutePath, next);
        // Preserve the active estimator/deep-link context without sending it
        // through the preference API or deriving the navigation origin from it.
        if (target === pathname) router.refresh();
        else {
          window.dispatchEvent(new CustomEvent("qcw:public-language-switch", {detail: {locale: next}}));
          const suffix = target === "/contact" || target === "/zh/contact"
            ? inquiryEntry(new URLSearchParams(search)).search
            : search + hash;
          router.push(target + suffix);
        }
      }
    } catch {
      setSwitchError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <LocaleContext.Provider value={{ locale, saving, switchError, switchLocale }}>
      {children}
    </LocaleContext.Provider>
  );
}


function LanguageSelect({ active, publicPath }: { active: EnabledLocale; publicPath?: string }) {
  const { saving, switchError, switchLocale } = useLocale();
  return <div className="locale-select">
    <select aria-label={t(active, "lang.switchLabel")} value={active} disabled={saving}
      onChange={event => void switchLocale(event.target.value as EnabledLocale,
        publicPath === undefined ? undefined : { publicRoutePath: publicPath })}>
      <option value="en-US" lang="en">English</option>
      <option value="zh-CN" lang="zh-CN">简体中文</option>
    </select>
    {switchError && <span className="small bad" role="alert">{t(active, "lang.saveFailed")}</span>}
  </div>;
}

export function PublicLanguageSwitcher({ path = "/", locale }: {
  path?: string;
  authenticated?: boolean;
  locale?: EnabledLocale;
}) {
  const ctx = useLocale();
  // A denied private route can render the public shell, and a manual quote
  // has a token-only URL. Neither has a /zh alias. Switch in place instead.
  const route=resolvePortalRoute(path);
  const canLocalizePath=!route || (route.area==="public" && route.view!=="public-manual-quote");
  return <LanguageSelect active={locale ?? ctx.locale} publicPath={canLocalizePath?path:undefined} />;
}

export function WorkspaceLanguageSwitcher({ locale }: { locale?: EnabledLocale }) {
  const ctx = useLocale();
  return <LanguageSelect active={locale ?? ctx.locale} />;
}
