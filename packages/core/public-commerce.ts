import type { DB } from "../db";
import { Problem } from "./common";
import { assertSiteAcceptingOrders } from "./global-config-inventory";
import { getPublicCatalogKnowledge } from "./knowledge-base";
import { getPublicPublishedPricingProjection } from "./pricing-engine";
import { calculatePublicMultiGroupEstimate } from "./public-estimator";

type PublicProduct = Awaited<ReturnType<typeof getPublicCatalogKnowledge>>["product_types"][number];
type PublishedBook = Awaited<ReturnType<typeof getPublicPublishedPricingProjection>>;
type Service = "inspection" | "compare" | "reference_match";
export type PriceExample = {
  service: Service;
  product: string | null;
  name_zh: string;
  name_en: string;
  quantity: number;
  amount_cents: number | null;
  currency: string;
  version: number | null;
  status: "priced" | "sandbox_priced" | "manual_quote_required" | "unavailable" |
    "no_published_pricing" | "paused" | "no_products" | "configuration_error";
};
export type PriceExamples = Record<Service, PriceExample>;

// The amounts are complete, reproducible basic-preset examples, NOT a
// minimum or unit tariff. Home, catalog and service pages share this read.
export async function publicPriceExamples(db: DB, products: PublicProduct[], book: PublishedBook): Promise<PriceExamples> {
  let paused = false;
  try {
    await assertSiteAcceptingOrders(db);
  } catch (e) {
    if (!(e instanceof Problem) || e.code !== "SITE_NOT_ACCEPTING_ORDERS") throw e;
    paused = true;
  }
  const online = products.filter(p=>p.quote_mode==="online_standard");
  const sample = online.find(p=>p.code==="t_shirt") ?? online[0] ?? products[0];
  async function example(service: Service, quantity:number): Promise<PriceExample> {
    const base = {
      service, product:sample?.code ?? null, name_zh:sample?.name_zh ?? "", name_en:sample?.name_en ?? "",
      quantity, amount_cents:null, currency:book?.currency ?? "USD", version:book?.book_version ?? null,
    };
    if (paused) return {...base,status:"paused"};
    if (!book) return {...base,status:"no_published_pricing"};
    if (!sample) return {...base,status:"no_products"};
    const quote = await calculatePublicMultiGroupEstimate(db,{
      service_groups:[{group_id:"example",service_type:service,product_type_code:sample.code,base_qty:quantity,preset:"basic"}],
    });
    if (quote.book_version_id!==book.book_version_id) return {...base,status:"configuration_error"};
    const priced = quote.status==="priced" || quote.status==="sandbox_priced";
    if (priced && (!Number.isSafeInteger(quote.total_cents) || Number(quote.total_cents)<0)) {
      return {...base,status:"configuration_error"};
    }
    return {...base,status:quote.status,amount_cents:priced ? quote.total_cents : null};
  }
  return {
    inspection: await example("inspection",1),
    compare: await example("compare",2),
    reference_match: await example("reference_match",1),
  };
}

export async function homepagePriceExamples(db: DB) {
  const knowledge = await getPublicCatalogKnowledge(db);
  return publicPriceExamples(db,knowledge.product_types,await getPublicPublishedPricingProjection(db));
}
