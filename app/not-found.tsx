"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { BRAND_ASSETS, BRAND_NAME } from "../packages/core/brand";
import { localizePublicPath } from "../packages/core/locale-contract";
import { useLocale } from "./i18n-client";

export function NotFound() {
  const { locale } = useLocale();
  const [pathZh, setPathZh] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/zh")) {
      setPathZh(true);
    }
  }, []);

  const isZh = locale === "zh-CN" || pathZh;
  const activeLocale = isZh ? "zh-CN" : "en-US";
  const copy = (zh: string, en: string) => (isZh ? zh : en);

  return (
    <main id="main-content" className="public-shell pub-not-found" lang={activeLocale}>
      <section className="panel" style={{ maxWidth: 760, margin: "48px auto" }}>
        <div style={{ marginBottom: 20 }}>
          <Link href={localizePublicPath("/", activeLocale)} className="wordmark" aria-label={copy(`${BRAND_NAME} 首页`, `${BRAND_NAME} home`)}>
            <img
              className="brand-wordmark-img"
              src={BRAND_ASSETS.wordmark}
              alt={BRAND_NAME}
              width={BRAND_ASSETS.width}
              height={BRAND_ASSETS.height}
            />
          </Link>
        </div>

        <p className="pub-eyebrow">{copy("HTTP 404 · 页面未找到", "HTTP 404 · PAGE NOT FOUND")}</p>
        <h1 style={{ marginBottom: 10 }}>{copy("页面未找到", "Page not found")}</h1>
        <p style={{ marginBottom: 22 }}>
          {copy(
            "您访问的公开页面或链接不存在或已变更。中国收货仓实物检验、供应商样品对比、确认样比对及客户订单工作台服务均正常运行，可通过下方正式入口继续操作。",
            "The page you requested does not exist or its URL has changed. Core receiving, product inspection, comparison, Golden Sample matching, and order workspace services continue operating normally.",
          )}
        </p>

        <div className="actions" style={{ gap: 10, flexWrap: "wrap" }}>
          <Link className="button primary" href={localizePublicPath("/", activeLocale)}>
            {copy("返回中文官网", "Back to Website")}
          </Link>
          <Link className="button" href={isZh ? "/" : "/zh"}>
            {copy("英文官网 (/)", "Chinese website (/zh)")}
          </Link>
          <Link className="button" href={localizePublicPath("/catalog", activeLocale)}>
            {copy("服务目录", "Services")}
          </Link>
          <Link className="button" href={localizePublicPath("/pricing", activeLocale)}>
            {copy("收费标准", "Pricing")}
          </Link>
          <Link className="button" href={localizePublicPath("/contact", activeLocale)}>
            {copy("联系客服", "Contact Support")}
          </Link>
          <Link className="button" href="/login">
            {copy("客户登录", "Customer Sign In")}
          </Link>
        </div>
      </section>
    </main>
  );
}

export default NotFound;
