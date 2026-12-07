import { pool } from "@/packages/db";
import { getPublicLiveness, getPublicReadiness } from "@/packages/core/monitoring-center";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ probe: string }> };

export async function GET(_req: Request, context: Context) {
  const { probe } = await context.params;
  if (probe === "live") {
    return Response.json(getPublicLiveness(), { status: 200 });
  }
  if (probe === "ready") {
    const readiness = await getPublicReadiness(pool);
    return Response.json(readiness.body, { status: readiness.httpStatus });
  }
  return Response.json({ error: { code: "NOT_FOUND", message: "Health probe not found." } }, { status: 404 });
}
