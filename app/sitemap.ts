import type { MetadataRoute } from "next";
import { pool } from "../packages/db";
import { localizePublicPath } from "../packages/core/locale-contract";
import { listIndexableCmsSitemapRoutes } from "../packages/core/website-cms";
import { PUBLIC_ROUTE_SEO_KEYS, publicSiteOrigin } from "./public-seo";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const origin = publicSiteOrigin();
  const now = new Date();
  let routes: Array<{ slug: string; updatedAt: Date }> = PUBLIC_ROUTE_SEO_KEYS.map((slug) => ({
    slug,
    updatedAt: now,
  }));

  try {
    const dbRoutes = await listIndexableCmsSitemapRoutes(pool);
    if (dbRoutes.length > 0) {
      routes = dbRoutes.map((r) => ({
        slug: r.slug,
        updatedAt: r.updated_at ? new Date(r.updated_at) : now,
      }));
    }
  } catch {
    // Fallback to static SEO registry during database-less build/preflight
  }

  const entries: MetadataRoute.Sitemap = [];
  for (const { slug, updatedAt } of routes) {
    const enPath = localizePublicPath(slug, "en-US");
    const zhPath = localizePublicPath(slug, "zh-CN");
    const enUrl = enPath === "/" ? origin : `${origin}${enPath}`;
    const zhUrl = `${origin}${zhPath}`;
    const priority = slug === "/" ? 1.0 : slug.startsWith("/legal") ? 0.4 : 0.8;
    const changeFrequency = slug.startsWith("/legal") ? "monthly" : "weekly";

    entries.push({
      url: enUrl,
      lastModified: updatedAt,
      changeFrequency,
      priority,
      alternates: {
        languages: {
          "en-US": enUrl,
          "zh-CN": zhUrl,
        },
      },
    });
    entries.push({
      url: zhUrl,
      lastModified: updatedAt,
      changeFrequency,
      priority,
      alternates: {
        languages: {
          "en-US": enUrl,
          "zh-CN": zhUrl,
        },
      },
    });
  }

  return entries;
}
