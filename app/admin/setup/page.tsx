import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { actorForSession } from "../../../packages/core/auth";
import { resolvePortalRoute } from "../../../packages/core/portal-routes";
import { ownerEntry } from "../../../packages/core/owner-bootstrap";
import { resolveAccountLocalePreferences } from "../../../packages/core/locale-contract";
import { getLocalePreferencesForActor } from "../../../packages/core/i18n-service";
import { pool, transaction } from "../../../packages/db";
import { Portal } from "../../portal";
import { OwnerEnrollment } from "./enroll";

export const metadata: Metadata = {
  title: "Opening setup · 开业准备", robots: { index: false, follow: false }, referrer: "no-referrer",
};

export default async function Page() {
  const jar = await cookies();
  const actor = await actorForSession(jar.get("session")?.value);
  const prefs = actor ? await getLocalePreferencesForActor(pool,actor).catch(() => null) : null;
  const locale = resolveAccountLocalePreferences({
    surface: "staff", manualPreference: jar.get("qcw_locale")?.value ?? null,
    accountUiLocale: prefs?.account_saved.ui_locale ?? null, acceptLanguageHeader:(await headers()).get("accept-language"),
  }).uiLocale;
  if (actor) {
    const path = "/admin/setup";
    return <Portal path={path} target={path} route={resolvePortalRoute(path)!} actor={actor} initialLocale={locale}/>;
  }
  const entry = await transaction(db => ownerEntry(db, jar.get("qcw_owner_setup")?.value ?? "")).catch(() => null);
  return <OwnerEnrollment initialEnglish={locale === "en-US"} entry={entry}/>;
}
