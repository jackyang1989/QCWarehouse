import type { Metadata } from "next";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { actorForSession, customerWorkspaceProfile } from "../../packages/core/auth";
import { transaction, pool } from "../../packages/db";
import { isDemo } from "../../packages/core/common";
import { getLocalePreferencesForActor } from "../../packages/core/i18n-service";
import { signInMethods } from "../../packages/core/integrations";
import { resolveAccountLocalePreferences, resolveLocalizedPublicPath } from "../../packages/core/locale-contract";
import { customerDestination, resolvePortalRoute, withDestination } from "../../packages/core/portal-routes";
import { getPublicCmsPage } from "../../packages/core/website-cms";
import { AccessShell, AccountRecovery, Login, Onboarding } from "../account-access";
import { PublicHomePage } from "../page";
import { Portal } from "../portal";
import { buildPageJsonLd, metadataForPath } from "../public-seo";

type Search = Record<string,string|string[]|undefined>;

const PUBLIC_MARKETING_VIEWS = new Set([
  "public-home",
  "catalog",
  "public-shipping-calculator",
  "how-it-works",
  "faq",
  "report-guide",
  "public-inquiry",
  "legal",
]);

// Share one request-scoped decision between H16 metadata and the rendered desk.
// Staff without an explicit choice start in Chinese, regardless of browser language.
const identifyContext = cache(async () => {
  const jar = await cookies();
  const actor = await actorForSession(jar.get("session")?.value);
  const prefs = actor ? await getLocalePreferencesForActor(pool, actor).catch(() => null) : null;
  const locale = resolveAccountLocalePreferences({
    surface: "staff",
    manualPreference: jar.get("qcw_locale")?.value ?? null,
    accountUiLocale: prefs?.account_saved.ui_locale ?? null,
  }).uiLocale;
  return { actor, locale };
});

export async function generateMetadata({params,searchParams}:{params:Promise<{page:string[]}>;searchParams:Promise<Search>}): Promise<Metadata> {
  const {page} = await params;
  if (page.some(segment => segment.includes("/"))) return {};
  const path = "/" + page.join("/");
  const route = resolvePortalRoute(path);
  if (!route) return {};
  if (route.view === "warehouse-identify") {
    return metadataForPath(path, false, route, undefined, null, (await identifyContext()).locale);
  }
  const isMarketing = route.area === "public" && PUBLIC_MARKETING_VIEWS.has(route.view);
  const next = route.view === "staff-login" ? (await searchParams).next : undefined;
  let cmsOverride: { title?: string; description?: string; ogImage?: string | null; indexable?: boolean } | null = null;
  if (isMarketing) {
    const { locale, canonicalBasePath } = resolveLocalizedPublicPath(path);
    const cms = await transaction((db) => getPublicCmsPage(db, canonicalBasePath, locale)).catch(() => null);
    if (cms) {
      cmsOverride = {
        title: cms.page.seo.title,
        description: cms.page.seo.description,
        ogImage: cms.page.seo.og_image,
        indexable: cms.page.indexable,
      };
    }
  }
  return metadataForPath(path, isMarketing, route, typeof next === "string" ? next : undefined, cmsOverride);
}

export default async function Page({params,searchParams}:{params:Promise<{page:string[]}>;searchParams:Promise<Search>}) {
  const {page}=await params;
  if(page.some(segment=>segment.includes("/"))) notFound();
  const path="/"+page.join("/");
  const route=resolvePortalRoute(path);
  const demo=isDemo();
  if(!route || route.view==="demo" && !demo) notFound();

  const jar=await cookies();
  const hdrs=await headers();
  const identification=route.view==="warehouse-identify"?await identifyContext():null;
  const actor=identification?identification.actor:await actorForSession(jar.get("session")?.value);
  let target=path;
  if(route.area!=="public") {
    const search=new URLSearchParams();
    for(const [key,values] of Object.entries(await searchParams)) {
      if(typeof values==="string") search.append(key,values);
      else values?.forEach(value=>search.append(key,value));
    }
    if(search.size) target+="?"+search;
  }
  if(!actor && route.area!=="public") {
    if(route.area==="customer") {
      const entry=jar.has("qcw_onboarding")?"/onboarding":"/login";
      redirect(withDestination(entry,customerDestination(target)));
    }
    redirect(withDestination("/staff/login",target));
  }
  if(route.view==="public-home") {
    return <PublicHomePage locale="zh-CN"/>;
  }
  if(route.view==="account-recovery") {
    const methods=await signInMethods(pool);
    const accessLocale=resolveAccountLocalePreferences({
      surface:"public",
      manualPreference:jar.get("qcw_locale")?.value??null,
      acceptLanguageHeader:hdrs.get("accept-language"),
    }).uiLocale;
    return <AccessShell staff={false} locale={accessLocale}><AccountRecovery emailAvailable={methods.email||methods.demo}/></AccessShell>;
  }
  if(route.view==="login"||route.view==="staff-login"||route.view==="onboarding") {
    const search=await searchParams;
    const next=typeof search.next==="string"?search.next:null;
    const customerNext=customerDestination(next);
    const staff=route.view==="staff-login";
    if(!staff&&actor?.kind==="customer") redirect(customerNext??"/account");
    if(route.view==="onboarding"&&!jar.has("qcw_onboarding")) redirect(withDestination("/login",customerNext));
    const accessLocale=resolveAccountLocalePreferences({
      surface:staff?"staff":"public",
      manualPreference:jar.get("qcw_locale")?.value??null,
      acceptLanguageHeader:hdrs.get("accept-language"),
    }).uiLocale;
    return <AccessShell staff={staff} locale={accessLocale}>{route.view==="onboarding"?<Onboarding next={customerNext} locale={accessLocale}/>:
      <Login staff={staff} methods={await signInMethods(pool)} next={staff?next:customerNext}
        verify={search.verify==="1"} oauth={typeof search.oauth==="string"?search.oauth:undefined} locale={accessLocale}/>}</AccessShell>;
  }

  const profile=route.area==="customer"&&actor?.kind==="customer"?await customerWorkspaceProfile(pool,actor):null;
  const acctPrefs=actor&&!identification?await getLocalePreferencesForActor(pool,actor).catch(()=>null):null;
  const surface=route.area==="public"?"public":route.area==="customer"?"customer":"staff";
  const initialLocale=identification?.locale??resolveAccountLocalePreferences({
    surface,
    // Signed manual quote URLs intentionally have no language alias. Respect the
    // in-place language choice without changing, redirecting or copying the token.
    explicitRouteLocale:route.area==="public"&&route.view!=="public-manual-quote"
      ? resolveLocalizedPublicPath(path).locale : null,
    manualPreference:jar.get("qcw_locale")?.value??null,
    accountUiLocale:acctPrefs?.account_saved.ui_locale??null,
    accountNotificationLocale:acctPrefs?.account_saved.notification_locale??null,
    accountReportLocale:acctPrefs?.account_saved.report_locale==="both"?"en-US":(acctPrefs?.account_saved.report_locale??null),
    acceptLanguageHeader:hdrs.get("accept-language"),
  }).uiLocale;

  const isMarketing=route.area==="public"&&PUBLIC_MARKETING_VIEWS.has(route.view);
  const canonicalBasePath=isMarketing?resolveLocalizedPublicPath(path).canonicalBasePath:"/";
  const cmsSeo=isMarketing
    ? await transaction((db) => getPublicCmsPage(db, canonicalBasePath, initialLocale)).catch(() => null)
    : null;
  const jsonLd=isMarketing
    ? buildPageJsonLd(canonicalBasePath, initialLocale, cmsSeo ? { title: cmsSeo.page.seo.title, description: cmsSeo.page.seo.description } : null)
    : null;

  return <>
    {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={{__html:JSON.stringify(jsonLd)}}/>}
    <Portal path={path} target={target} route={route} actor={actor} demo={demo}
      timeZone={profile?.timezone??undefined} customerAccount={profile?.primary_email??profile?.display_name??undefined}
      initialLocale={initialLocale}/>
  </>;
}
