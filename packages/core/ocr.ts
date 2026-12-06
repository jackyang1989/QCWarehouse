import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
import { pool, transaction, type DB } from "../db";
import { audit, guard, hash, one, organization, Problem, uuid, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import {
  assertSafeExternalUrl,
  ensureIntegrationProvidersSeeded,
  recordIntegrationEvent,
  resolveProviderSecret,
  sanitizeOcrDiagnosticText,
  type EnvMode,
  type ProviderRow,
} from "./integrations-admin";
import { isPdfBytes, validatePdfBytes } from "./media";
import type { ObjectStorageProvider } from "./object-storage";
import { parseOcrDocument, type OcrRawBlock, type ParsedOcrDocument } from "./ocr-parser";
import { requireStaffPermission } from "./rbac-admin";
import { resolveObjectStorageProviderForRead } from "./storage-service";

const execFileAsync = promisify(execFile);

export type OcrPurpose = "purchase_evidence" | "size_chart" | "general_text";
export type OcrLedgerStatus =
  | "succeeded"
  | "needs_review"
  | "failed"
  | "blocked_budget"
  | "blocked_rate_limit"
  | "fallback_triggered";

const ALLOWED_OCR_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
const NON_RETRYABLE_ERROR_CODES = new Set([
  "PDF_ENCRYPTED",
  "PDF_CORRUPT",
  "PDF_PAGE_LIMIT",
  "PDF_EMPTY",
  "FILE_TOO_LARGE",
  "OCR_UNCONFIGURED",
]);

interface Stage1Result {
  ok: boolean;
  provider_key: string;
  environment: EnvMode;
  page_count: number;
  full_text: string;
  avg_confidence: number;
  blocks: OcrRawBlock[];
  latency_ms: number;
  cost_estimate_usd: number;
  retry_count: number;
  error_code?: string;
  error_message?: string;
}

interface PreparedProvider {
  provider: ProviderRow;
  secretApiKey: string | null;
}

interface LedgerAttemptRecord {
  provider_key: string;
  environment: EnvMode;
  status: OcrLedgerStatus;
  billable_units: number;
  cost_estimate_usd: number;
  error_code?: string | null;
  latency_ms?: number | null;
}

export async function recordOcrUsageLedger(
  db: Pick<DB, "query">,
  entry: {
    provider_key: string;
    environment: EnvMode;
    job_id?: string | null;
    org_id?: string | null;
    purpose: OcrPurpose | "admin_test";
    billable_units?: number;
    cost_estimate_usd?: number;
    status: OcrLedgerStatus;
    error_code?: string | null;
    latency_ms?: number | null;
    is_test?: boolean;
    actor_id?: string | null;
  },
) {
  await db.query(
    `insert into ocr_provider_usage_ledger (
       provider_key, environment, job_id, org_id, purpose,
       billable_units, cost_estimate_usd, status, error_code, latency_ms, is_test, actor_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      entry.provider_key,
      entry.environment,
      entry.job_id ?? null,
      entry.org_id ?? null,
      entry.purpose,
      Math.max(0, entry.billable_units ?? 1),
      Math.max(0, Number(entry.cost_estimate_usd ?? 0)),
      entry.status,
      entry.error_code ?? null,
      entry.latency_ms ?? null,
      Boolean(entry.is_test),
      entry.actor_id ?? null,
    ],
  );
}

async function recordBlockedUsageOutOfBand(entry: {
  provider_key: string;
  environment: EnvMode;
  org_id: string | null;
  purpose: OcrPurpose | "admin_test";
  status: "blocked_budget" | "blocked_rate_limit";
  error_code: string;
  is_test: boolean;
  actor_id: string | null;
}) {
  await recordOcrUsageLedger(pool, {
    ...entry,
    job_id: null,
    billable_units: 0,
    cost_estimate_usd: 0,
    latency_ms: 0,
  });
}

async function runPaddleOcr(bytes: Buffer, mime: string, provider: ProviderRow): Promise<Stage1Result> {
  const started = Date.now();
  const config = provider.config ?? {};
  const maxPages = Math.max(1, Math.min(30, Number(config.max_pages ?? 10)));
  const maxFileMb = Math.max(1, Math.min(50, Number(config.max_file_mb ?? 15)));
  const maxRetries = Math.max(0, Math.min(2, Number(config.max_retries ?? 1)));
  const timeoutMs = Math.max(5000, Math.min(60000, Number(config.timeout_ms ?? 25000)));

  if (bytes.length > maxFileMb * 1024 * 1024) {
    return {
      ok: false,
      provider_key: "paddle_ocr",
      environment: provider.environment,
      page_count: 1,
      full_text: "",
      avg_confidence: 0,
      blocks: [],
      latency_ms: Date.now() - started,
      cost_estimate_usd: 0,
      retry_count: 0,
      error_code: "FILE_TOO_LARGE",
      error_message: `File exceeds ${maxFileMb} MB provider limit.`,
    };
  }

  const ext = mime === "application/pdf" ? ".pdf" : mime === "image/jpeg" ? ".jpg" : mime === "image/webp" ? ".webp" : ".png";
  const dir = await mkdtemp(path.join(os.tmpdir(), "qcw-ocr-"));
  const filePath = path.join(dir, `doc${ext}`);

  try {
    await writeFile(filePath, bytes);
    let lastFail: Stage1Result | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let stdout = "";
      try {
        const execRes = await execFileAsync(
          "python3",
          ["scripts/ocr_engine.py", "--input", filePath, "--mime", mime, "--max-pages", String(maxPages)],
          { cwd: process.cwd(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
        );
        stdout = execRes.stdout;
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        if (e.stdout && e.stdout.trim().startsWith("{")) {
          stdout = e.stdout;
        } else {
          lastFail = {
            ok: false,
            provider_key: "paddle_ocr",
            environment: provider.environment,
            page_count: 1,
            full_text: "",
            avg_confidence: 0,
            blocks: [],
            latency_ms: Date.now() - started,
            cost_estimate_usd: 0,
            retry_count: attempt,
            error_code: "PADDLE_OCR_EXEC_FAILED",
            error_message: sanitizeOcrDiagnosticText(e.stderr || e.message || "PaddleOCR process failed"),
          };
          if (attempt < maxRetries) continue;
          return lastFail;
        }
      }

      const parsed = JSON.parse(stdout.trim()) as {
        ok: boolean;
        page_count?: number;
        full_text?: string;
        avg_confidence?: number;
        blocks?: OcrRawBlock[];
        code?: string;
        error?: string;
      };
      const latency = Date.now() - started;
      if (!parsed.ok) {
        const code = parsed.code ?? "OCR_FAILED";
        const fail: Stage1Result = {
          ok: false,
          provider_key: "paddle_ocr",
          environment: provider.environment,
          page_count: parsed.page_count ?? 1,
          full_text: "",
          avg_confidence: 0,
          blocks: [],
          latency_ms: latency,
          cost_estimate_usd: 0,
          retry_count: attempt,
          error_code: code,
          error_message: sanitizeOcrDiagnosticText(parsed.error ?? "OCR extraction failed."),
        };
        if (NON_RETRYABLE_ERROR_CODES.has(code) || attempt >= maxRetries) {
          return fail;
        }
        lastFail = fail;
        continue;
      }

      return {
        ok: true,
        provider_key: "paddle_ocr",
        environment: provider.environment,
        page_count: parsed.page_count ?? 1,
        full_text: parsed.full_text ?? "",
        avg_confidence: parsed.avg_confidence ?? 0,
        blocks: parsed.blocks ?? [],
        latency_ms: latency,
        cost_estimate_usd: 0,
        retry_count: attempt,
      };
    }
    return lastFail!;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runGoogleVisionOcr(
  apiKey: string | null,
  bytes: Buffer,
  mime: string,
  provider: ProviderRow,
): Promise<Stage1Result> {
  const started = Date.now();
  const config = provider.config ?? {};
  const maxFileMb = Math.max(1, Math.min(50, Number(config.max_file_mb ?? 15)));
  if (bytes.length > maxFileMb * 1024 * 1024) {
    return {
      ok: false,
      provider_key: "google_vision_ocr",
      environment: provider.environment,
      page_count: 1,
      full_text: "",
      avg_confidence: 0,
      blocks: [],
      latency_ms: Date.now() - started,
      cost_estimate_usd: 0,
      retry_count: 0,
      error_code: "FILE_TOO_LARGE",
      error_message: `File exceeds ${maxFileMb} MB provider limit.`,
    };
  }

  if (!apiKey) {
    return {
      ok: false,
      provider_key: "google_vision_ocr",
      environment: provider.environment,
      page_count: 1,
      full_text: "",
      avg_confidence: 0,
      blocks: [],
      latency_ms: Date.now() - started,
      cost_estimate_usd: 0,
      retry_count: 0,
      error_code: "OCR_UNCONFIGURED",
      error_message: "Google Cloud Vision API key is not configured.",
    };
  }

  const endpoint =
    typeof config.endpoint === "string" && config.endpoint.trim()
      ? config.endpoint.trim()
      : "https://vision.googleapis.com/v1/images:annotate";
  assertSafeExternalUrl(endpoint, ["vision.googleapis.com"]);
  const timeoutMs = Math.max(5000, Math.min(45000, Number(config.timeout_ms ?? 15000)));
  const maxPages = Math.max(1, Math.min(30, Number(config.max_pages ?? 10)));
  const maxRetries = Math.max(0, Math.min(3, Number(config.max_retries ?? 2)));
  const isPdf = mime === "application/pdf";
  if (isPdf) {
    try {
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: false });
      const pages = doc.getPageCount();
      if (pages > maxPages) {
        return {
          ok: false,
          provider_key: "google_vision_ocr",
          environment: provider.environment,
          page_count: pages,
          full_text: "",
          avg_confidence: 0,
          blocks: [],
          latency_ms: Date.now() - started,
          cost_estimate_usd: 0,
          retry_count: 0,
          error_code: "PDF_PAGE_LIMIT",
          error_message: `PDF has ${pages} pages, exceeding maximum ${maxPages} pages.`,
        };
      }
    } catch {
      return {
        ok: false,
        provider_key: "google_vision_ocr",
        environment: provider.environment,
        page_count: 1,
        full_text: "",
        avg_confidence: 0,
        blocks: [],
        latency_ms: Date.now() - started,
        cost_estimate_usd: 0,
        retry_count: 0,
        error_code: "PDF_CORRUPT",
        error_message: "Failed to parse or decrypt PDF.",
      };
    }
  }
  const targetUrl = isPdf
    ? endpoint.replace("/images:annotate", "/files:annotate")
    : endpoint;
  assertSafeExternalUrl(targetUrl, ["vision.googleapis.com"]);

  const languageHints = Array.isArray(config.languages)
    ? config.languages.filter((l): l is string => typeof l === "string" && l.length > 0).slice(0, 8)
    : [];
  const imageContext = languageHints.length > 0 ? { languageHints } : undefined;

  const payload = isPdf
    ? {
        requests: [
          {
            inputConfig: { content: bytes.toString("base64"), mimeType: "application/pdf" },
            features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
            ...(imageContext ? { imageContext } : {}),
          },
        ],
      }
    : {
        requests: [
          {
            image: { content: bytes.toString("base64") },
            features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
            ...(imageContext ? { imageContext } : {}),
          },
        ],
      };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "X-goog-api-key": apiKey },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latency = Date.now() - started;
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        const fail: Stage1Result = {
          ok: false,
          provider_key: "google_vision_ocr",
          environment: provider.environment,
          page_count: 1,
          full_text: "",
          avg_confidence: 0,
          blocks: [],
          latency_ms: latency,
          cost_estimate_usd: 0,
          retry_count: attempt,
          error_code: `VISION_HTTP_${res.status}`,
          error_message: sanitizeOcrDiagnosticText(await res.text()),
        };
        if (retryable && attempt < maxRetries) continue;
        return fail;
      }

      const body = (await res.json()) as {
        responses?: Array<{
          fullTextAnnotation?: { text?: string };
          responses?: Array<{ fullTextAnnotation?: { text?: string } }>;
        }>;
      };
      const r0 = body.responses?.[0];
      const pages = r0?.responses ?? (r0 ? [r0] : []);
      const pageTexts: string[] = [];
      const blocks: OcrRawBlock[] = [];
      pages.forEach((p, pageIdx) => {
        const pageNum = pageIdx + 1;
        const text = p.fullTextAnnotation?.text?.trim() ?? "";
        if (!text) return;
        pageTexts.push(text);
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            blocks.push({
              page: pageNum,
              text: trimmed,
              confidence: 0.9,
              bbox: null,
            });
          }
        }
      });
      const fullText = pageTexts.join("\n");
      const unitCost = Number(config.unit_price_per_1k_usd ?? 1.5) / 1000;
      const pageCount = Math.max(1, pages.length);
      return {
        ok: true,
        provider_key: "google_vision_ocr",
        environment: provider.environment,
        page_count: pageCount,
        full_text: fullText,
        avg_confidence: blocks.length > 0 ? 0.9 : 0,
        blocks,
        latency_ms: latency,
        cost_estimate_usd: Number((pageCount * unitCost).toFixed(6)),
        retry_count: attempt,
      };
    } catch (err) {
      const fail: Stage1Result = {
        ok: false,
        provider_key: "google_vision_ocr",
        environment: provider.environment,
        page_count: 1,
        full_text: "",
        avg_confidence: 0,
        blocks: [],
        latency_ms: Date.now() - started,
        cost_estimate_usd: 0,
        retry_count: attempt,
        error_code: "VISION_NETWORK_ERROR",
        error_message: sanitizeOcrDiagnosticText(err instanceof Error ? err.message : "Vision API call failed"),
      };
      if (attempt < maxRetries) continue;
      return fail;
    }
  }

  return {
    ok: false,
    provider_key: "google_vision_ocr",
    environment: provider.environment,
    page_count: 1,
    full_text: "",
    avg_confidence: 0,
    blocks: [],
    latency_ms: Date.now() - started,
    cost_estimate_usd: 0,
    retry_count: maxRetries,
    error_code: "VISION_NETWORK_ERROR",
    error_message: "Vision API call failed after retries.",
  };
}

async function runConfiguredEngine(prepared: PreparedProvider, bytes: Buffer, mime: string): Promise<Stage1Result> {
  const { provider, secretApiKey } = prepared;
  if (provider.provider_key === "paddle_ocr") {
    return runPaddleOcr(bytes, mime, provider);
  }
  if (provider.provider_key === "google_vision_ocr") {
    return runGoogleVisionOcr(secretApiKey, bytes, mime, provider);
  }
  return {
    ok: false,
    provider_key: provider.provider_key,
    environment: provider.environment,
    page_count: 1,
    full_text: "",
    avg_confidence: 0,
    blocks: [],
    latency_ms: 0,
    cost_estimate_usd: 0,
    retry_count: 0,
    error_code: "UNSUPPORTED_OCR_ENGINE",
    error_message: `Engine '${provider.provider_key}' is not configured for execution.`,
  };
}

async function checkProviderRateAndBudget(
  db: DB,
  provider: ProviderRow,
  excludeJobId?: string,
): Promise<{
  allowed: boolean;
  blockStatus?: "blocked_rate_limit" | "blocked_budget";
  errorCode?: string;
  errorMessage?: string;
}> {
  const cfg = provider.config ?? {};
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`ocr_provider_limit:${provider.provider_key}`]);

  const maxConcurrency = Math.max(1, Math.min(50, Number(cfg.max_concurrency ?? 4)));
  const dailyCallLimit = Math.max(1, Math.min(1_000_000, Number(cfg.daily_call_limit ?? 500)));
  const monthlyCallLimit = Math.max(1, Math.min(10_000_000, Number(cfg.monthly_call_limit ?? 10000)));
  const freeTierUnits = Math.max(0, Number(cfg.free_tier_units_monthly ?? 0));
  const unitPricePer1k = Math.max(0, Number(cfg.unit_price_per_1k_usd ?? cfg.cost_per_1k_pages_usd ?? 0));
  const monthlyBudgetUsd = cfg.monthly_budget_usd != null ? Math.max(0, Number(cfg.monthly_budget_usd)) : null;

  const activeRow = await one<{ active_count: number }>(
    db,
    `select count(*)::int as active_count
     from ocr_jobs
     where provider_key = $1 and state = 'processing' and ($2::uuid is null or id <> $2::uuid)`,
    [provider.provider_key, excludeJobId ?? null],
  );
  if (activeRow.active_count >= maxConcurrency) {
    return {
      allowed: false,
      blockStatus: "blocked_rate_limit",
      errorCode: "OCR_PROVIDER_RATE_LIMITED",
      errorMessage: `OCR provider '${provider.provider_key}' reached concurrency limit (${maxConcurrency}).`,
    };
  }

  const usage = await one<{
    day_calls: number;
    month_calls: number;
    month_units: number;
    month_spend_usd: string;
  }>(
    db,
    `select
       count(*) filter (
         where usage_day = (now() AT TIME ZONE 'UTC')::date
           and status in ('succeeded', 'needs_review', 'failed')
           and is_test = false
       )::int as day_calls,
       count(*) filter (
         where usage_month = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
           and status in ('succeeded', 'needs_review', 'failed')
           and is_test = false
       )::int as month_calls,
       coalesce(sum(billable_units) filter (
         where usage_month = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
           and status in ('succeeded', 'needs_review', 'failed')
           and is_test = false
       ), 0)::int as month_units,
       coalesce(sum(cost_estimate_usd) filter (
         where usage_month = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
           and status in ('succeeded', 'needs_review', 'failed')
           and is_test = false
       ), 0)::text as month_spend_usd
     from ocr_provider_usage_ledger
     where provider_key = $1`,
    [provider.provider_key],
  );

  if (usage.day_calls >= dailyCallLimit) {
    return {
      allowed: false,
      blockStatus: "blocked_rate_limit",
      errorCode: "OCR_PROVIDER_RATE_LIMITED",
      errorMessage: `OCR provider '${provider.provider_key}' reached daily call limit (${dailyCallLimit}/day UTC).`,
    };
  }
  if (usage.month_calls >= monthlyCallLimit) {
    return {
      allowed: false,
      blockStatus: "blocked_rate_limit",
      errorCode: "OCR_PROVIDER_RATE_LIMITED",
      errorMessage: `OCR provider '${provider.provider_key}' reached monthly call limit (${monthlyCallLimit}/month UTC).`,
    };
  }

  if (unitPricePer1k > 0 && monthlyBudgetUsd !== null) {
    const recordedSpend = Number(usage.month_spend_usd ?? 0);
    const overFreeUnits = Math.max(0, usage.month_units - freeTierUnits);
    const computedOverFreeSpend = (overFreeUnits / 1000) * unitPricePer1k;
    const freeTierExhausted = usage.month_units >= freeTierUnits;
    const billableSpend = freeTierUnits > 0 ? computedOverFreeSpend : Math.max(recordedSpend, computedOverFreeSpend);
    if (freeTierExhausted && (monthlyBudgetUsd === 0 || billableSpend >= monthlyBudgetUsd)) {
      return {
        allowed: false,
        blockStatus: "blocked_budget",
        errorCode: "OCR_BUDGET_EXCEEDED",
        errorMessage: `OCR provider '${provider.provider_key}' reached monthly budget cap ($${monthlyBudgetUsd.toFixed(2)}).`,
      };
    }
  }

  return { allowed: true };
}

async function prepareOrderedOcrProviders(
  db: DB,
  options: {
    preferredProviderKey?: string;
    isTest?: boolean;
    excludeJobId?: string;
    orgId?: string | null;
    purpose?: OcrPurpose | "admin_test";
    actorId?: string | null;
  } = {},
): Promise<{
  eligible: PreparedProvider[];
  blockedReasons: Array<{
    provider_key: string;
    environment: EnvMode;
    status: "blocked_budget" | "blocked_rate_limit";
    error_code: string;
    error_message: string;
  }>;
  totalConfiguredCount: number;
}> {
  await ensureIntegrationProvidersSeeded(db);
  let rows: ProviderRow[];
  if (options.preferredProviderKey) {
    const exact = await one<ProviderRow>(
      db,
      "select * from integration_providers where provider_key = $1 and domain = 'ocr'",
      [options.preferredProviderKey],
    );
    rows = [exact];
  } else {
    rows = (
      await db.query<ProviderRow>(
        `select * from integration_providers
         where domain = 'ocr' and enabled = true
         order by is_primary desc, priority asc, provider_key asc`,
      )
    ).rows;
    if (options.purpose && options.purpose !== "admin_test") {
      rows = rows.filter((p) => {
        const sp = p.config?.supported_purposes;
        return !Array.isArray(sp) || sp.length === 0 || sp.includes(options.purpose);
      });
    }
  }

  const eligible: PreparedProvider[] = [];
  const blockedReasons: Array<{
    provider_key: string;
    environment: EnvMode;
    status: "blocked_budget" | "blocked_rate_limit";
    error_code: string;
    error_message: string;
  }> = [];

  for (const p of rows) {
    if (!options.isTest) {
      const check = await checkProviderRateAndBudget(db, p, options.excludeJobId);
      if (!check.allowed && check.blockStatus && check.errorCode) {
        blockedReasons.push({
          provider_key: p.provider_key,
          environment: p.environment,
          status: check.blockStatus,
          error_code: check.errorCode,
          error_message: check.errorMessage ?? "Provider quota exceeded.",
        });
        continue;
      }
    }
    const secretApiKey =
      p.provider_key === "google_vision_ocr"
        ? await resolveProviderSecret(db, "google_vision_ocr", p.environment, "api_key")
        : null;
    eligible.push({ provider: p, secretApiKey });
  }

  return { eligible, blockedReasons, totalConfiguredCount: rows.length };
}

function executePreparedOcrPipeline(
  bytes: Buffer,
  mime: string,
  eligible: PreparedProvider[],
  blockedReasons: Array<{
    provider_key: string;
    environment: EnvMode;
    status: "blocked_budget" | "blocked_rate_limit";
    error_code: string;
    error_message: string;
  }>,
  allowFallback: boolean,
): Promise<{
  stage1: Stage1Result;
  parsed: ParsedOcrDocument;
  fallbackUsed: string | null;
  ledgerRecords: LedgerAttemptRecord[];
  allBlockedCode: string | null;
  allBlockedMessage: string | null;
}> {
  return (async () => {
    const ledgerRecords: LedgerAttemptRecord[] = blockedReasons.map((b) => ({
      provider_key: b.provider_key,
      environment: b.environment,
      status: b.status,
      billable_units: 0,
      cost_estimate_usd: 0,
      error_code: b.error_code,
      latency_ms: 0,
    }));

    if (eligible.length === 0 && blockedReasons.length > 0) {
      const topBlock = blockedReasons.find((b) => b.error_code === "OCR_BUDGET_EXCEEDED") ?? blockedReasons[0];
      const stage1: Stage1Result = {
        ok: false,
        provider_key: topBlock.provider_key,
        environment: topBlock.environment,
        page_count: 1,
        full_text: "",
        avg_confidence: 0,
        blocks: [],
        latency_ms: 0,
        cost_estimate_usd: 0,
        retry_count: 0,
        error_code: topBlock.error_code,
        error_message: topBlock.error_message,
      };
      return {
        stage1,
        parsed: {
          platform: null,
          supplier_name: null,
          platform_order_no: null,
          tracking_no: null,
          order_date: null,
          currency: null,
          candidates: [],
          warnings: [topBlock.error_message],
          needs_review: true,
        },
        fallbackUsed: null,
        ledgerRecords,
        allBlockedCode: topBlock.error_code,
        allBlockedMessage: topBlock.error_message,
      };
    }

    let primary = await runConfiguredEngine(eligible[0], bytes, mime);
    let fallbackUsed: string | null = null;

    const shouldFallback =
      allowFallback &&
      ((!primary.ok && !NON_RETRYABLE_ERROR_CODES.has(primary.error_code ?? "")) ||
        (primary.ok && primary.avg_confidence < 0.45 && eligible.length > 1));

    if (shouldFallback && eligible.length > 1) {
      ledgerRecords.push({
        provider_key: primary.provider_key,
        environment: primary.environment,
        status: "fallback_triggered",
        billable_units: primary.ok ? primary.page_count : 0,
        cost_estimate_usd: primary.cost_estimate_usd,
        error_code: primary.error_code ?? "LOW_CONFIDENCE",
        latency_ms: primary.latency_ms,
      });
      for (const candidateEngine of eligible.slice(1)) {
        const attempt = await runConfiguredEngine(candidateEngine, bytes, mime);
        if (attempt.ok) {
          fallbackUsed = candidateEngine.provider.provider_key;
          primary = attempt;
          break;
        }
        ledgerRecords.push({
          provider_key: attempt.provider_key,
          environment: attempt.environment,
          status: "failed",
          billable_units: 0,
          cost_estimate_usd: attempt.cost_estimate_usd,
          error_code: attempt.error_code ?? "OCR_FAILED",
          latency_ms: attempt.latency_ms,
        });
      }
    }

    const parsed = primary.ok
      ? parseOcrDocument(primary.full_text, primary.blocks, primary.avg_confidence)
      : {
          platform: null,
          supplier_name: null,
          platform_order_no: null,
          tracking_no: null,
          order_date: null,
          currency: null,
          candidates: [],
          warnings: [primary.error_message ?? "OCR failed."],
          needs_review: true,
        };

    const terminalStatus: OcrLedgerStatus = !primary.ok
      ? "failed"
      : parsed.needs_review
        ? "needs_review"
        : "succeeded";

    ledgerRecords.push({
      provider_key: primary.provider_key,
      environment: primary.environment,
      status: terminalStatus,
      billable_units: primary.ok ? primary.page_count : 0,
      cost_estimate_usd: primary.cost_estimate_usd,
      error_code: primary.error_code ?? null,
      latency_ms: primary.latency_ms,
    });

    return {
      stage1: primary,
      parsed,
      fallbackUsed,
      ledgerRecords,
      allBlockedCode: null,
      allBlockedMessage: null,
    };
  })();
}

async function persistCandidatesForJob(
  db: DB,
  jobId: string,
  orgId: string | null,
  parsed: ParsedOcrDocument,
) {
  await db.query("delete from ocr_candidates where job_id=$1", [jobId]);
  for (const cand of parsed.candidates) {
    await db.query(
      `insert into ocr_candidates (
         id, job_id, org_id, sort_index, status, platform, supplier_name, platform_order_no, tracking_no,
         item_name, sku_code, color, size, quantity, unit_price_text, currency, order_date,
         confidence, field_confidences, bbox, raw_excerpt
       ) values ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,$20)`,
      [
        uuid(),
        jobId,
        orgId,
        cand.sort_index,
        cand.platform,
        cand.supplier_name,
        cand.platform_order_no,
        cand.tracking_no,
        cand.item_name,
        cand.sku_code,
        cand.color,
        cand.size,
        cand.quantity,
        cand.unit_price_text,
        cand.currency,
        cand.order_date,
        cand.confidence,
        JSON.stringify(cand.field_confidences),
        JSON.stringify(cand.bbox),
        cand.raw_excerpt,
      ],
    );
  }
}

interface ResolvedJobSourceLocator {
  mime: string;
  inlineBytes: Buffer | null;
  storageProvider: ObjectStorageProvider | null;
  storageObj: {
    id: string;
    storage_instance_id: string | null;
    storage_provider_key: string;
    object_key: string;
    visibility: string;
    verified_sha256: string | null;
    expected_sha256: string;
    size_bytes: string | number;
    mime: string;
  } | null;
}

async function loadJobSourceLocator(
  db: Pick<DB, "query">,
  job: {
    id: string;
    org_id: string | null;
    media_id: string | null;
    storage_object_id: string | null;
    file_mime: string;
  },
): Promise<ResolvedJobSourceLocator> {
  if (job.storage_object_id) {
    const obj = await one<{
      id: string;
      org_id: string | null;
      storage_instance_id: string | null;
      storage_provider_key: string;
      object_key: string;
      visibility: string;
      status: string;
      declared_mime: string;
      detected_mime: string | null;
      verified_sha256: string | null;
      expected_sha256: string;
      size_bytes: string | number;
    }>(
      db,
      `select id, org_id, storage_instance_id, storage_provider_key, object_key, visibility, status,
              declared_mime, detected_mime, verified_sha256, expected_sha256, size_bytes
       from storage_objects where id = $1`,
      [job.storage_object_id],
    );
    guard(obj.org_id === job.org_id, "FORBIDDEN", "Storage object workspace mismatch.", 403);
    guard(obj.status === "ready", "OBJECT_NOT_READY", "Storage object is not ready for OCR.", 409);
    const mime = obj.detected_mime ?? obj.declared_mime;
    const { provider } = await resolveObjectStorageProviderForRead(db, obj);
    return {
      mime,
      inlineBytes: null,
      storageProvider: provider,
      storageObj: {
        id: obj.id,
        storage_instance_id: obj.storage_instance_id,
        storage_provider_key: obj.storage_provider_key,
        object_key: obj.object_key,
        visibility: obj.visibility,
        verified_sha256: obj.verified_sha256,
        expected_sha256: obj.expected_sha256,
        size_bytes: obj.size_bytes,
        mime,
      },
    };
  }

  guard(Boolean(job.media_id), "OCR_MEDIA_MISSING", "OCR job has no linked media asset or storage object.", 409);
  const asset = await one<{ object_key: string; mime: string }>(
    db,
    "select object_key, mime from media_assets where id=$1 and status='ready'",
    [job.media_id],
  );
  const pf = (await db.query<{ data: Buffer; mime: string }>("select data, mime from private_files where key=$1", [asset.object_key])).rows[0];
  if (pf) {
    return { mime: asset.mime || pf.mime, inlineBytes: pf.data, storageProvider: null, storageObj: null };
  }

  const migrated = (
    await db.query<{
      id: string;
      org_id: string | null;
      storage_instance_id: string | null;
      storage_provider_key: string;
      object_key: string;
      visibility: string;
      status: string;
      declared_mime: string;
      detected_mime: string | null;
      verified_sha256: string | null;
      expected_sha256: string;
      size_bytes: string | number;
    }>(
      `select id, org_id, storage_instance_id, storage_provider_key, object_key, visibility, status,
              declared_mime, detected_mime, verified_sha256, expected_sha256, size_bytes
       from storage_objects where object_key = $1 and status = 'ready' limit 1`,
      [asset.object_key],
    )
  ).rows[0];
  guard(migrated && migrated.org_id === job.org_id, "OCR_SOURCE_MISSING", "OCR source file is unavailable.", 409);
  const { provider } = await resolveObjectStorageProviderForRead(db, migrated);
  return {
    mime: asset.mime || migrated.detected_mime || migrated.declared_mime,
    inlineBytes: null,
    storageProvider: provider,
    storageObj: {
      id: migrated.id,
      storage_instance_id: migrated.storage_instance_id,
      storage_provider_key: migrated.storage_provider_key,
      object_key: migrated.object_key,
      visibility: migrated.visibility,
      verified_sha256: migrated.verified_sha256,
      expected_sha256: migrated.expected_sha256,
      size_bytes: migrated.size_bytes,
      mime: asset.mime,
    },
  };
}

async function readSourceBytesFromLocator(locator: ResolvedJobSourceLocator): Promise<Buffer> {
  if (locator.inlineBytes) return locator.inlineBytes;
  const obj = locator.storageObj;
  const provider = locator.storageProvider;
  guard(obj && provider, "OCR_SOURCE_MISSING", "OCR source object is missing.", 409);
  const stream = await provider.getObjectStream(obj.object_key);
  const bytes = Buffer.from(await new Response(stream.body).arrayBuffer());
  const expectedSha = (obj.verified_sha256 ?? obj.expected_sha256)?.toLowerCase();
  if (expectedSha) {
    const actualSha = createHash("sha256").update(bytes).digest("hex").toLowerCase();
    guard(actualSha === expectedSha, "STORAGE_DIGEST_MISMATCH", "Object storage SHA-256 verification failed.", 409);
  }
  return bytes;
}

async function finalizeJobExecution(
  db: DB,
  jobId: string,
  jobMeta: {
    org_id: string | null;
    purpose: OcrPurpose;
    created_by: string | null;
    storage_object_id: string | null;
  },
  outcome: Awaited<ReturnType<typeof executePreparedOcrPipeline>>,
  options?: { abortIfCancelled?: boolean; managedByOutboxWorker?: boolean },
) {
  if (options?.abortIfCancelled) {
    const current = await one<{ state: string }>(db, "select state from ocr_jobs where id=$1 for update", [jobId]);
    if (current.state === "canceled") {
      if (!options?.managedByOutboxWorker) {
        await db.query(
          `update outbox_events set processed_at = coalesce(processed_at, now())
           where type = 'ocr.extract' and payload->>'job_id' = $1 and processed_at is null`,
          [jobId],
        );
      }
      return getOcrJobRaw(db, jobId);
    }
  }

  const { stage1, parsed, fallbackUsed, ledgerRecords } = outcome;
  const nextState = !stage1.ok ? "failed" : parsed.needs_review ? "needs_review" : "completed";

  if (stage1.ok) {
    await persistCandidatesForJob(db, jobId, jobMeta.org_id, parsed);
  }

  const sanitizedErrorMsg = stage1.error_message ? sanitizeOcrDiagnosticText(stage1.error_message) : null;
  const diagnostics = {
    attempts_ledger: ledgerRecords.map((r) => ({
      provider_key: r.provider_key,
      status: r.status,
      error_code: r.error_code ?? null,
      latency_ms: r.latency_ms ?? null,
    })),
    retries_used: stage1.retry_count,
    fallback_used: fallbackUsed,
    candidate_count: parsed.candidates.length,
    error_code: stage1.error_code ?? null,
    error_message: sanitizedErrorMsg,
  };

  await db.query(
    `update ocr_jobs
     set provider_key = $2,
         fallback_provider_key = $3,
         state = $4,
         page_count = $5,
         confidence = $6,
         raw_text = $7,
         raw_blocks = $8::jsonb,
         parsed_summary = $9::jsonb,
         warnings = $10::jsonb,
         error_code = $11,
         error_message = $12,
         latency_ms = $13,
         cost_estimate_usd = $14,
         diagnostics = $15::jsonb,
         completed_at = now()
     where id = $1`,
    [
      jobId,
      stage1.provider_key,
      fallbackUsed,
      nextState,
      stage1.page_count,
      stage1.avg_confidence,
      stage1.full_text,
      JSON.stringify(stage1.blocks),
      JSON.stringify({
        platform: parsed.platform,
        supplier_name: parsed.supplier_name,
        platform_order_no: parsed.platform_order_no,
        tracking_no: parsed.tracking_no,
        order_date: parsed.order_date,
        currency: parsed.currency,
        candidate_count: parsed.candidates.length,
        purpose: jobMeta.purpose,
      }),
      JSON.stringify(parsed.warnings),
      stage1.error_code ?? null,
      sanitizedErrorMsg,
      stage1.latency_ms,
      stage1.cost_estimate_usd,
      JSON.stringify(diagnostics),
    ],
  );

  for (const rec of ledgerRecords) {
    await recordOcrUsageLedger(db, {
      provider_key: rec.provider_key,
      environment: rec.environment,
      job_id: jobId,
      org_id: jobMeta.org_id,
      purpose: jobMeta.purpose,
      billable_units: rec.billable_units,
      cost_estimate_usd: rec.cost_estimate_usd,
      status: rec.status,
      error_code: rec.error_code ?? null,
      latency_ms: rec.latency_ms ?? null,
      is_test: false,
      actor_id: jobMeta.created_by,
    });
  }

  if (jobMeta.storage_object_id) {
    await db.query(
      `insert into storage_access_audit(object_id, actor_id, actor_kind, action, status)
       values($1, $2, 'system', 'stream_read', 'granted_ocr')`,
      [jobMeta.storage_object_id, jobMeta.created_by],
    );
  }

  if (!options?.managedByOutboxWorker) {
    await db.query(
      `update outbox_events set processed_at = coalesce(processed_at, now())
       where type = 'ocr.extract' and payload->>'job_id' = $1 and processed_at is null`,
      [jobId],
    );
  }

  await recordIntegrationEvent(db, {
    provider_key: stage1.provider_key,
    environment: stage1.environment,
    event_kind: "ocr_executed",
    status: stage1.ok ? (nextState === "needs_review" ? "warn" : "ok") : "error",
    latency_ms: stage1.latency_ms,
    cost_estimate_usd: stage1.cost_estimate_usd,
    summary: stage1.ok
      ? `OCR ${nextState} (${jobMeta.purpose}): ${parsed.candidates.length} candidate(s), avg conf ${(stage1.avg_confidence * 100).toFixed(0)}%.`
      : sanitizeOcrDiagnosticText(`OCR failed [${stage1.error_code}]: ${sanitizedErrorMsg ?? "unknown"}`),
    meta: { job_id: jobId, purpose: jobMeta.purpose, pages: stage1.page_count, fallback_used: fallbackUsed },
    actor_id: jobMeta.created_by,
  });

  return getOcrJobRaw(db, jobId);
}

/**
 * Worker-safe isolated OCR job runner: keeps Postgres row locks ONLY in tiny Phase 1 & Phase 3 transactions
 * so slow OCR subprocess or remote HTTPS calls NEVER hold database locks (TASK-238A / §54).
 */
export async function runOcrJobIsolated(jobId: string, opts?: { managedByOutboxWorker?: boolean }) {
  const prep = await transaction(async (db) => {
    const job = await one<{
      id: string;
      org_id: string | null;
      media_id: string | null;
      storage_object_id: string | null;
      purpose: OcrPurpose;
      requested_provider_key: string | null;
      file_mime: string;
      provider_key: string;
      state: string;
      created_by: string | null;
    }>(
      db,
      `select id, org_id, media_id, storage_object_id, purpose, requested_provider_key,
              file_mime, provider_key, state, created_by
       from ocr_jobs where id=$1 for update`,
      [jobId],
    );

    if (job.state === "completed" || job.state === "needs_review" || job.state === "canceled") {
      return { skip: true as const, result: await getOcrJobRaw(db, jobId) };
    }

    await db.query(
      "update ocr_jobs set state='processing', attempts=attempts+1, started_at=coalesce(started_at, now()) where id=$1",
      [jobId],
    );

    const locator = await loadJobSourceLocator(db, job);
    const { eligible, blockedReasons, totalConfiguredCount } = await prepareOrderedOcrProviders(db, {
      preferredProviderKey: job.requested_provider_key ?? undefined,
      isTest: false,
      excludeJobId: jobId,
      orgId: job.org_id,
      purpose: job.purpose,
      actorId: job.created_by,
    });

    return {
      skip: false as const,
      job,
      locator,
      eligible,
      blockedReasons,
      totalConfiguredCount,
    };
  });

  if (prep.skip) return prep.result;

  const { job, locator, eligible, blockedReasons, totalConfiguredCount } = prep;
  if (totalConfiguredCount === 0) {
    return transaction(async (db) => {
      await db.query(
        `update ocr_jobs
         set state = 'failed',
             error_code = 'OCR_DISABLED',
             error_message = 'No OCR engine is currently enabled.',
             diagnostics = jsonb_build_object('error_code', 'OCR_DISABLED', 'error_message', 'No OCR engine is currently enabled.'),
             completed_at = now()
         where id = $1`,
        [jobId],
      );
      if (!opts?.managedByOutboxWorker) {
        await db.query(
          `update outbox_events set processed_at = coalesce(processed_at, now())
           where type = 'ocr.extract' and payload->>'job_id' = $1 and processed_at is null`,
          [jobId],
        );
      }
      return getOcrJobRaw(db, jobId);
    });
  }

  try {
    const bytes = await readSourceBytesFromLocator(locator);
    const outcome = await executePreparedOcrPipeline(
      bytes,
      locator.mime,
      eligible,
      blockedReasons,
      !job.requested_provider_key,
    );

    return transaction((db) =>
      finalizeJobExecution(
        db,
        jobId,
        {
          org_id: job.org_id,
          purpose: job.purpose,
          created_by: job.created_by,
          storage_object_id: locator.storageObj?.id ?? job.storage_object_id,
        },
        outcome,
        { abortIfCancelled: true, managedByOutboxWorker: opts?.managedByOutboxWorker },
      ),
    );
  } catch (err) {
    const errCode = err instanceof Problem ? err.code : "OCR_EXECUTION_FAILED";
    const errMsg = sanitizeOcrDiagnosticText(err instanceof Error ? err.message : "OCR execution failed.");
    return transaction(async (db) => {
      const cur = await one<{ state: string; provider_key: string }>(
        db,
        "select state, provider_key from ocr_jobs where id=$1 for update",
        [jobId],
      );
      if (cur.state !== "canceled") {
        await db.query(
          `update ocr_jobs
           set state = 'failed',
               error_code = $2,
               error_message = $3,
               diagnostics = jsonb_build_object('error_code', $2::text, 'error_message', $3::text, 'recovered_from', $4::text),
               completed_at = now()
           where id = $1`,
          [jobId, errCode, errMsg, cur.state],
        );
        await recordOcrUsageLedger(db, {
          provider_key: cur.provider_key,
          environment: eligible[0]?.provider.environment ?? "live",
          job_id: jobId,
          org_id: job.org_id,
          purpose: job.purpose,
          billable_units: 0,
          cost_estimate_usd: 0,
          status: "failed",
          error_code: errCode,
          latency_ms: 0,
          is_test: false,
          actor_id: job.created_by,
        });
      }
      if (!opts?.managedByOutboxWorker) {
        await db.query(
          `update outbox_events set processed_at = coalesce(processed_at, now()), last_error = $2
           where type = 'ocr.extract' and payload->>'job_id' = $1 and processed_at is null`,
          [jobId, errCode],
        );
      }
      return getOcrJobRaw(db, jobId);
    });
  }
}

export async function runOcrJob(db: DB, jobId: string, opts?: { throwOnLimit?: boolean }) {
  const job = await one<{
    id: string;
    org_id: string | null;
    media_id: string | null;
    storage_object_id: string | null;
    purpose: OcrPurpose;
    requested_provider_key: string | null;
    file_mime: string;
    provider_key: string;
    state: string;
    created_by: string | null;
  }>(
    db,
    `select id, org_id, media_id, storage_object_id, purpose, requested_provider_key,
            file_mime, provider_key, state, created_by
     from ocr_jobs where id=$1 for update`,
    [jobId],
  );

  if (job.state === "completed" || job.state === "needs_review" || job.state === "canceled") {
    return getOcrJobRaw(db, jobId);
  }

  await db.query("update ocr_jobs set state='processing', attempts=attempts+1, started_at=coalesce(started_at, now()) where id=$1", [
    jobId,
  ]);

  const locator = await loadJobSourceLocator(db, job);
  const bytes = await readSourceBytesFromLocator(locator);
  const { eligible, blockedReasons, totalConfiguredCount } = await prepareOrderedOcrProviders(db, {
    preferredProviderKey: job.requested_provider_key ?? undefined,
    isTest: false,
    excludeJobId: jobId,
    orgId: job.org_id,
    purpose: job.purpose,
    actorId: job.created_by,
  });

  guard(totalConfiguredCount > 0, "OCR_DISABLED", "No OCR engine is currently enabled.", 503);

  const outcome = await executePreparedOcrPipeline(
    bytes,
    locator.mime,
    eligible,
    blockedReasons,
    !job.requested_provider_key,
  );

  if (opts?.throwOnLimit && outcome.allBlockedCode) {
    for (const b of blockedReasons) {
      await recordBlockedUsageOutOfBand({
        provider_key: b.provider_key,
        environment: b.environment,
        org_id: job.org_id,
        purpose: job.purpose,
        status: b.status,
        error_code: b.error_code,
        is_test: false,
        actor_id: job.created_by,
      });
    }
    throw new Problem(
      outcome.allBlockedCode,
      outcome.allBlockedMessage ?? "OCR provider rate limit or budget reached.",
      429,
    );
  }

  return finalizeJobExecution(
    db,
    jobId,
    {
      org_id: job.org_id,
      purpose: job.purpose,
      created_by: job.created_by,
      storage_object_id: locator.storageObj?.id ?? job.storage_object_id,
    },
    outcome,
  );
}

async function getOcrJobRaw(db: Pick<DB, "query">, jobId: string) {
  const job = await one<Record<string, unknown>>(db, "select * from ocr_jobs where id=$1", [jobId]);
  const candidates = (
    await db.query<Record<string, unknown>>("select * from ocr_candidates where job_id=$1 order by sort_index asc, created_at asc", [
      jobId,
    ])
  ).rows;
  return { job, candidates };
}

async function getPrimaryEnabledOcrProvider(db: Pick<DB, "query">): Promise<ProviderRow | null> {
  await ensureIntegrationProvidersSeeded(db as DB);
  return (
    await db.query<ProviderRow>(
      `select * from integration_providers
       where domain = 'ocr' and enabled = true
       order by is_primary desc, priority asc, provider_key asc
       limit 1`,
    )
  ).rows[0] ?? null;
}

async function assertOrgOcrQuota(db: Pick<DB, "query">, org: string) {
  const primary = await getPrimaryEnabledOcrProvider(db);
  guard(primary, "OCR_DISABLED", "No OCR engine is currently enabled.", 503);

  const dailyQuota = Math.max(1, Number(primary.config?.daily_quota_per_org ?? 50));
  const concurrencyLimit = Math.max(1, Number(primary.config?.concurrent_jobs_per_org ?? 3));
  const retentionDays = Math.max(1, Number(primary.config?.retention_days ?? 90));
  const maxFileMb = Math.max(1, Math.min(50, Number(primary.config?.max_file_mb ?? 15)));

  const usage = await one<{ daily_count: number; active_count: number }>(
    db,
    `select
       count(*) filter (where created_at > now() - interval '24 hours' and is_test=false)::int as daily_count,
       count(*) filter (where state in ('queued','processing') and is_test=false)::int as active_count
     from ocr_jobs where org_id=$1`,
    [org],
  );

  guard(usage.daily_count < dailyQuota, "OCR_QUOTA_EXCEEDED", `Daily OCR limit (${dailyQuota} files/24h) reached.`, 429);
  guard(usage.active_count < concurrencyLimit, "OCR_CONCURRENCY_LIMIT", "Too many active OCR jobs; wait for current job to finish.", 429);
  return { primaryProviderKey: primary.provider_key, retentionDays, maxFileMb };
}

export async function getCustomerOcrAvailability(db: Pick<DB, "query">, actor: Actor) {
  organization(actor);
  await ensureIntegrationProvidersSeeded(db as DB);
  const providers = (
    await db.query<{
      provider_key: string;
      display_name: string;
      is_primary: boolean;
      health_status: string;
    }>(
      `select provider_key, display_name, is_primary, health_status
       from integration_providers
       where domain = 'ocr' and enabled = true
       order by is_primary desc, priority asc, provider_key asc`,
    )
  ).rows;
  const enabled = providers.length > 0;
  return {
    enabled,
    manual_fallback_available: true as const,
    reason_code: enabled ? null : "OCR_DISABLED",
    active_providers: providers.map((p) => ({
      provider_key: p.provider_key,
      display_name: p.display_name,
      is_primary: p.is_primary,
      healthy: p.health_status !== "error" && p.health_status !== "blocked",
    })),
  };
}

export async function enqueueOcrJob(
  db: DB,
  actor: Actor,
  input: {
    media_id?: string;
    storage_object_id?: string;
    order_id?: string;
    batch_key?: string;
    purpose?: OcrPurpose;
    force_rerun?: boolean;
    execute_now?: boolean;
  },
) {
  const org = organization(actor);
  await ensureIntegrationProvidersSeeded(db);

  const sourceCount = (input.media_id ? 1 : 0) + (input.storage_object_id ? 1 : 0);
  guard(sourceCount === 1, "INVALID_OCR_SOURCE", "Provide exactly one of media_id or storage_object_id.", 422);
  const purpose: OcrPurpose = input.purpose ?? "purchase_evidence";

  if (input.order_id) {
    const ord = await one<{ org_id: string }>(db, "select org_id from orders where id=$1", [input.order_id]);
    guard(ord.org_id === org, "FORBIDDEN", "Order belongs to another workspace.", 403);
  }

  let sourceSha = "";
  let sourceMime = "";
  let sourceSizeBytes = 0;
  let sourceMediaId: string | null = null;
  let sourceStorageObjectId: string | null = null;

  if (input.media_id) {
    const asset = await one<{
      id: string;
      org_id: string | null;
      kind: string;
      mime: string;
      sha256: string;
      status: string;
    }>(db, "select id, org_id, kind, mime, sha256, status from media_assets where id=$1", [input.media_id]);

    guard(asset.org_id === org, "FORBIDDEN", "This attachment belongs to another workspace.", 403);
    guard(asset.kind === "attachment", "INVALID_MEDIA_KIND", "Only purchase evidence attachments support OCR extraction.", 422);
    guard(asset.status === "ready", "MEDIA_NOT_READY", "Complete file upload before starting OCR extraction.", 409);
    sourceSha = asset.sha256;
    sourceMime = asset.mime;
    sourceMediaId = asset.id;
  } else if (input.storage_object_id) {
    const obj = await one<{
      id: string;
      org_id: string | null;
      visibility: string;
      status: string;
      declared_mime: string;
      detected_mime: string | null;
      verified_sha256: string | null;
      expected_sha256: string;
      size_bytes: string | number;
    }>(
      db,
      `select id, org_id, visibility, status, declared_mime, detected_mime, verified_sha256, expected_sha256, size_bytes
       from storage_objects where id=$1`,
      [input.storage_object_id],
    );
    guard(obj.org_id === org, "FORBIDDEN", "This storage object belongs to another workspace.", 403);
    guard(obj.visibility === "private", "INVALID_MEDIA_KIND", "Only private workspace objects support OCR extraction.", 422);
    guard(obj.status === "ready", "OBJECT_NOT_READY", "Complete file upload before starting OCR extraction.", 409);
    sourceMime = obj.detected_mime ?? obj.declared_mime;
    guard(ALLOWED_OCR_MIMES.has(sourceMime), "UNSUPPORTED_OCR_MIME", "Only JPEG, PNG, WebP images and PDF files support OCR extraction.", 422);
    sourceSizeBytes = Number(obj.size_bytes);
    sourceSha = obj.verified_sha256 ?? obj.expected_sha256;
    sourceStorageObjectId = obj.id;
  }

  const { primaryProviderKey, retentionDays, maxFileMb } = await assertOrgOcrQuota(db, org);
  if (sourceStorageObjectId) {
    guard(
      sourceSizeBytes <= maxFileMb * 1024 * 1024,
      "FILE_TOO_LARGE",
      `File exceeds ${maxFileMb} MB OCR size limit.`,
      413,
    );
  }

  if (!input.force_rerun) {
    const existing = sourceMediaId
      ? (
          await db.query<{ id: string }>(
            `select id from ocr_jobs
             where org_id=$1 and media_id=$2 and purpose=$3 and state in ('completed','needs_review','queued','processing')
             order by created_at desc limit 1`,
            [org, sourceMediaId, purpose],
          )
        ).rows[0]
      : (
          await db.query<{ id: string }>(
            `select id from ocr_jobs
             where org_id=$1 and storage_object_id=$2 and purpose=$3 and state in ('completed','needs_review','queued','processing')
             order by created_at desc limit 1`,
            [org, sourceStorageObjectId, purpose],
          )
        ).rows[0];
    if (existing) {
      return { ...(await getOcrJobRaw(db, existing.id)), deduplicated: true };
    }

    const cachedBySha = (
      await db.query<{
        id: string;
        provider_key: string;
        state: string;
        page_count: number;
        confidence: number;
        raw_text: string;
        raw_blocks: unknown;
        parsed_summary: Record<string, unknown>;
        warnings: unknown;
      }>(
        `select id, provider_key, state, page_count, confidence, raw_text, raw_blocks, parsed_summary, warnings
         from ocr_jobs
         where org_id=$1 and file_sha256=$2 and purpose=$3 and state in ('completed','needs_review') and is_test=false
         order by created_at desc limit 1`,
        [org, sourceSha, purpose],
      )
    ).rows[0];

    if (cachedBySha && cachedBySha.raw_text) {
      const clonedJobId = uuid();
      await db.query(
        `insert into ocr_jobs (
           id, org_id, order_id, media_id, storage_object_id, purpose, batch_key, file_sha256, file_mime, page_count,
           provider_key, state, confidence, raw_text, raw_blocks, parsed_summary, warnings, latency_ms,
           attempts, created_by, completed_at, expires_at
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,1,1,$18,now(), now() + make_interval(days => $19))`,
        [
          clonedJobId,
          org,
          input.order_id ?? null,
          sourceMediaId,
          sourceStorageObjectId,
          purpose,
          input.batch_key ?? null,
          sourceSha,
          sourceMime,
          cachedBySha.page_count,
          cachedBySha.provider_key,
          cachedBySha.state,
          cachedBySha.confidence,
          cachedBySha.raw_text,
          JSON.stringify(cachedBySha.raw_blocks ?? []),
          JSON.stringify({ ...(cachedBySha.parsed_summary ?? {}), deduplicated_from_job_id: cachedBySha.id, purpose }),
          JSON.stringify(cachedBySha.warnings ?? []),
          actor.id,
          retentionDays,
        ],
      );
      const sourceCands = (await db.query("select * from ocr_candidates where job_id=$1 order by sort_index asc", [cachedBySha.id])).rows;
      for (const c of sourceCands) {
        await db.query(
          `insert into ocr_candidates (
             id, job_id, org_id, sort_index, status, platform, supplier_name, platform_order_no, tracking_no,
             item_name, sku_code, color, size, quantity, unit_price_text, currency, order_date,
             confidence, field_confidences, bbox, raw_excerpt
           ) values ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,$20)`,
          [
            uuid(),
            clonedJobId,
            org,
            c.sort_index,
            c.platform,
            c.supplier_name,
            c.platform_order_no,
            c.tracking_no,
            c.item_name,
            c.sku_code,
            c.color,
            c.size,
            c.quantity,
            c.unit_price_text,
            c.currency,
            c.order_date,
            c.confidence,
            JSON.stringify(c.field_confidences ?? {}),
            JSON.stringify(c.bbox ?? null),
            c.raw_excerpt,
          ],
        );
      }
      await audit(db, actor, "ocr_job_deduplicated", "ocr_jobs", clonedJobId, {
        source_job_id: cachedBySha.id,
        purpose,
      });
      return { ...(await getOcrJobRaw(db, clonedJobId)), deduplicated: true };
    }
  }

  const jobId = uuid();
  await db.query(
    `insert into ocr_jobs (
       id, org_id, order_id, media_id, storage_object_id, purpose, batch_key, file_sha256, file_mime,
       provider_key, state, created_by, expires_at
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued',$11, now() + make_interval(days => $12))`,
    [
      jobId,
      org,
      input.order_id ?? null,
      sourceMediaId,
      sourceStorageObjectId,
      purpose,
      input.batch_key ?? null,
      sourceSha,
      sourceMime,
      primaryProviderKey,
      actor.id,
      retentionDays,
    ],
  );

  await db.query(`insert into outbox_events (type, payload) values ('ocr.extract', $1::jsonb)`, [
    JSON.stringify({ job_id: jobId, purpose }),
  ]);

  await audit(db, actor, "ocr_job_enqueued", "ocr_jobs", jobId, {
    media_id: sourceMediaId,
    storage_object_id: sourceStorageObjectId,
    purpose,
    mime: sourceMime,
  });

  if (input.execute_now) {
    return { ...(await runOcrJob(db, jobId, { throwOnLimit: true })), deduplicated: false };
  }
  return { ...(await getOcrJobRaw(db, jobId)), deduplicated: false };
}

export async function listCustomerOcrJobs(db: DB, actor: Actor, orderId?: string) {
  const org = organization(actor);
  const ocrAvailable = await getCustomerOcrAvailability(db, actor);
  const jobs = (
    await db.query<Record<string, unknown>>(
      `select j.*, m.mime media_mime, m.size_bytes media_size_bytes
       from ocr_jobs j
       left join media_assets m on m.id = j.media_id
       where j.org_id = $1 and j.is_test = false
         ${orderId ? "and j.order_id = $2" : ""}
       order by j.created_at desc
       limit 40`,
      orderId ? [org, orderId] : [org],
    )
  ).rows;
  if (jobs.length === 0) return { jobs: [], ocr_available: ocrAvailable };
  const jobIds = jobs.map((j) => String(j.id));
  const cands = (
    await db.query<Record<string, unknown>>(
      `select * from ocr_candidates where job_id = any($1::uuid[]) order by sort_index asc, created_at asc`,
      [jobIds],
    )
  ).rows;
  const byJob = new Map<string, Array<Record<string, unknown>>>();
  for (const c of cands) {
    const jid = String(c.job_id);
    const list = byJob.get(jid) ?? [];
    list.push(c);
    byJob.set(jid, list);
  }
  return {
    jobs: jobs.map((j) => ({ ...j, candidates: byJob.get(String(j.id)) ?? [] })),
    ocr_available: ocrAvailable,
  };
}

export async function getOcrJobDetail(db: DB, actor: Actor, jobId: string) {
  const row = await one<{ id: string; org_id: string | null }>(db, "select id, org_id from ocr_jobs where id=$1", [jobId]);
  if (actor.kind === "customer") {
    guard(row.org_id === organization(actor), "FORBIDDEN", "OCR job belongs to another workspace.", 403);
  } else {
    await requireStaffPermission(db, actor, "ocr.read");
  }
  return getOcrJobRaw(db, jobId);
}

export async function retryOcrJob(db: DB, actor: Actor, jobId: string) {
  const org = organization(actor);
  const row = await one<{ id: string; org_id: string | null; state: string; expires_at: string | null }>(
    db,
    "select id, org_id, state, expires_at from ocr_jobs where id=$1 for update",
    [jobId],
  );
  guard(row.org_id === org, "FORBIDDEN", "OCR job belongs to another workspace.", 403);
  guard(!row.expires_at || new Date(row.expires_at).getTime() > Date.now(), "OCR_JOB_EXPIRED", "Expired OCR job cannot be retried.", 409);
  guard(["failed", "needs_review"].includes(row.state), "OCR_RETRY_NOT_ALLOWED", `Cannot retry OCR job in '${row.state}' state.`, 409);
  const hasConfirmed = (
    await db.query("select 1 from ocr_candidates where job_id=$1 and status='confirmed' limit 1", [jobId])
  ).rowCount;
  guard(!hasConfirmed, "CANDIDATES_ALREADY_CONFIRMED", "Confirmed OCR candidates already exist on this job; upload a new file instead.", 409);
  await assertOrgOcrQuota(db, org);
  await db.query("update ocr_jobs set state='queued', error_code=null, error_message=null where id=$1", [jobId]);
  return runOcrJob(db, jobId, { throwOnLimit: true });
}

export async function updateOcrCandidate(
  db: DB,
  actor: Actor,
  candidateId: string,
  patch: {
    status?: "pending" | "confirmed" | "rejected";
    platform?: string | null;
    supplier_name?: string | null;
    platform_order_no?: string | null;
    tracking_no?: string | null;
    item_name?: string;
    sku_code?: string | null;
    color?: string | null;
    size?: string | null;
    quantity?: number;
    unit_price_text?: string | null;
    currency?: string | null;
    order_date?: string | null;
  },
) {
  const org = organization(actor);
  const cand = await one<{ id: string; job_id: string; org_id: string | null; status: string }>(
    db,
    "select id, job_id, org_id, status from ocr_candidates where id=$1 for update",
    [candidateId],
  );
  guard(cand.org_id === org, "FORBIDDEN", "Candidate belongs to another workspace.", 403);
  guard(!["merged", "split"].includes(cand.status), "CANDIDATE_SUPERSEDED", "Superseded candidate cannot be edited.", 409);

  if (patch.quantity !== undefined) {
    guard(Number.isInteger(patch.quantity) && patch.quantity >= 1 && patch.quantity <= 9999, "INVALID_QTY", "Quantity must be between 1 and 9999.", 422);
  }
  if (patch.item_name !== undefined) {
    guard(patch.item_name.trim().length >= 1, "INVALID_ITEM_NAME", "Item name cannot be empty.", 422);
  }

  const updated = await one<Record<string, unknown>>(
    db,
    `update ocr_candidates
     set status = coalesce($2, status),
         platform = case when $3::boolean then $4 else platform end,
         supplier_name = case when $5::boolean then $6 else supplier_name end,
         platform_order_no = case when $7::boolean then $8 else platform_order_no end,
         tracking_no = case when $9::boolean then $10 else tracking_no end,
         item_name = coalesce($11, item_name),
         sku_code = case when $12::boolean then $13 else sku_code end,
         color = case when $14::boolean then $15 else color end,
         size = case when $16::boolean then $17 else size end,
         quantity = coalesce($18, quantity),
         unit_price_text = case when $19::boolean then $20 else unit_price_text end,
         currency = case when $21::boolean then $22 else currency end,
         order_date = case when $23::boolean then $24 else order_date end,
         updated_by = $25,
         updated_at = now()
     where id = $1
     returning *`,
    [
      candidateId,
      patch.status ?? null,
      patch.platform !== undefined,
      patch.platform ?? null,
      patch.supplier_name !== undefined,
      patch.supplier_name ?? null,
      patch.platform_order_no !== undefined,
      patch.platform_order_no ?? null,
      patch.tracking_no !== undefined,
      patch.tracking_no ?? null,
      patch.item_name?.trim() ?? null,
      patch.sku_code !== undefined,
      patch.sku_code ?? null,
      patch.color !== undefined,
      patch.color ?? null,
      patch.size !== undefined,
      patch.size ?? null,
      patch.quantity ?? null,
      patch.unit_price_text !== undefined,
      patch.unit_price_text ?? null,
      patch.currency !== undefined,
      patch.currency ?? null,
      patch.order_date !== undefined,
      patch.order_date ?? null,
      actor.id,
    ],
  );
  return { candidate: updated };
}

export async function mergeOcrCandidates(db: DB, actor: Actor, jobId: string, candidateIds: string[]) {
  const org = organization(actor);
  const uniqueIds = [...new Set(candidateIds)];
  guard(uniqueIds.length >= 2, "MERGE_REQUIRES_TWO", "Select at least 2 candidates to merge.", 422);

  const job = await one<{ id: string; org_id: string | null }>(db, "select id, org_id from ocr_jobs where id=$1", [jobId]);
  guard(job.org_id === org, "FORBIDDEN", "OCR job belongs to another workspace.", 403);

  const rows = (
    await db.query<{
      id: string;
      status: string;
      sort_index: number;
      platform: string | null;
      supplier_name: string | null;
      platform_order_no: string | null;
      tracking_no: string | null;
      item_name: string;
      sku_code: string | null;
      color: string | null;
      size: string | null;
      quantity: number;
      unit_price_text: string | null;
      currency: string | null;
      order_date: string | null;
      confidence: number;
      bbox: unknown;
      raw_excerpt: string | null;
    }>(
      "select * from ocr_candidates where job_id=$1 and id = any($2::uuid[]) order by sort_index asc for update",
      [jobId, uniqueIds],
    )
  ).rows;
  guard(rows.length === uniqueIds.length, "CANDIDATE_NOT_FOUND", "One or more selected candidates do not belong to this job.", 404);
  guard(rows.every((r) => ["pending", "confirmed"].includes(r.status)), "INVALID_MERGE_STATE", "Only pending/confirmed candidates can be merged.", 409);

  const first = rows[0];
  const mergedQty = rows.reduce((acc, r) => acc + r.quantity, 0);
  const mergedId = uuid();

  await db.query("update ocr_candidates set status='merged', updated_by=$2, updated_at=now() where id = any($1::uuid[])", [
    uniqueIds,
    actor.id,
  ]);

  const inserted = await one<Record<string, unknown>>(
    db,
    `insert into ocr_candidates (
       id, job_id, org_id, sort_index, status, platform, supplier_name, platform_order_no, tracking_no,
       item_name, sku_code, color, size, quantity, unit_price_text, currency, order_date,
       confidence, field_confidences, bbox, raw_excerpt, updated_by
     ) values ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,$20,$21)
     returning *`,
    [
      mergedId,
      jobId,
      org,
      first.sort_index,
      rows.find((r) => r.platform)?.platform ?? null,
      rows.find((r) => r.supplier_name)?.supplier_name ?? null,
      rows.find((r) => r.platform_order_no)?.platform_order_no ?? null,
      rows.find((r) => r.tracking_no)?.tracking_no ?? null,
      first.item_name,
      rows.find((r) => r.sku_code)?.sku_code ?? null,
      rows.find((r) => r.color)?.color ?? null,
      rows.find((r) => r.size)?.size ?? null,
      mergedQty,
      first.unit_price_text,
      first.currency,
      first.order_date,
      Math.min(...rows.map((r) => Number(r.confidence))),
      JSON.stringify({ merged_from: uniqueIds }),
      JSON.stringify(first.bbox),
      rows.map((r) => r.raw_excerpt ?? "").filter(Boolean).join(" | ").slice(0, 220),
      actor.id,
    ],
  );

  return { merged_candidate: inserted, ...(await getOcrJobRaw(db, jobId)) };
}

export async function splitOcrCandidate(db: DB, actor: Actor, candidateId: string, quantities: number[]) {
  const org = organization(actor);
  guard(
    Array.isArray(quantities) && quantities.length >= 2 && quantities.length <= 20 && quantities.every((q) => Number.isInteger(q) && q >= 1),
    "INVALID_SPLIT",
    "Provide at least 2 positive integer split quantities.",
    422,
  );
  const src = await one<{
    id: string;
    job_id: string;
    org_id: string | null;
    status: string;
    sort_index: number;
    platform: string | null;
    supplier_name: string | null;
    platform_order_no: string | null;
    tracking_no: string | null;
    item_name: string;
    sku_code: string | null;
    color: string | null;
    size: string | null;
    quantity: number;
    unit_price_text: string | null;
    currency: string | null;
    order_date: string | null;
    confidence: number;
    bbox: unknown;
    raw_excerpt: string | null;
  }>(db, "select * from ocr_candidates where id=$1 for update", [candidateId]);

  guard(src.org_id === org, "FORBIDDEN", "Candidate belongs to another workspace.", 403);
  guard(["pending", "confirmed"].includes(src.status), "INVALID_SPLIT_STATE", "Only pending/confirmed candidates can be split.", 409);

  await db.query("update ocr_candidates set status='split', updated_by=$2, updated_at=now() where id=$1", [candidateId, actor.id]);

  const createdIds: string[] = [];
  for (let i = 0; i < quantities.length; i++) {
    const cid = uuid();
    createdIds.push(cid);
    await db.query(
      `insert into ocr_candidates (
         id, job_id, org_id, sort_index, status, platform, supplier_name, platform_order_no, tracking_no,
         item_name, sku_code, color, size, quantity, unit_price_text, currency, order_date,
         confidence, field_confidences, bbox, raw_excerpt, updated_by
       ) values ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,$20,$21)`,
      [
        cid,
        src.job_id,
        org,
        src.sort_index * 100 + i + 1,
        src.platform,
        src.supplier_name,
        src.platform_order_no,
        src.tracking_no,
        src.item_name,
        src.sku_code,
        src.color,
        src.size,
        quantities[i],
        src.unit_price_text,
        src.currency,
        src.order_date,
        src.confidence,
        JSON.stringify({ split_from: candidateId }),
        JSON.stringify(src.bbox),
        src.raw_excerpt,
        actor.id,
      ],
    );
  }

  return { created_candidate_ids: createdIds, ...(await getOcrJobRaw(db, src.job_id)) };
}

export async function confirmOcrCandidates(
  db: DB,
  actor: Actor,
  jobId: string,
  candidateIds: string[],
  edits: { candidate_id: string; patch: Parameters<typeof updateOcrCandidate>[3] }[] = [],
) {
  const org = organization(actor);
  const uniqueIds = [...new Set(candidateIds)];
  guard(uniqueIds.length >= 1, "NO_CANDIDATES_SELECTED", "Select at least one candidate row to confirm.", 422);
  guard(
    new Set(edits.map((edit) => edit.candidate_id)).size === edits.length &&
      edits.every((edit) => uniqueIds.includes(edit.candidate_id)),
    "INVALID_CANDIDATE_EDITS",
    "Edit only the candidates selected for confirmation.",
    422,
  );

  const job = await one<{ id: string; org_id: string | null; media_id: string | null; storage_object_id: string | null }>(
    db,
    "select id, org_id, media_id, storage_object_id from ocr_jobs where id=$1",
    [jobId],
  );
  guard(job.org_id === org, "FORBIDDEN", "OCR job belongs to another workspace.", 403);

  const rows = (
    await db.query<{
      id: string;
      status: string;
      item_name: string;
      quantity: number;
    }>("select id, status, item_name, quantity from ocr_candidates where job_id=$1 and id = any($2::uuid[]) order by id for update", [
      jobId,
      uniqueIds,
    ])
  ).rows;
  guard(rows.length === uniqueIds.length, "CANDIDATE_NOT_FOUND", "Selected candidates do not match this OCR job.", 404);

  for (const r of rows) {
    guard(["pending", "confirmed"].includes(r.status), "CANDIDATE_NOT_CONFIRMABLE", "Rejected or superseded candidates cannot be confirmed.", 409);
  }
  for (const edit of edits) {
    const result = await updateOcrCandidate(db, actor, edit.candidate_id, edit.patch);
    const row = rows.find((r) => r.id === edit.candidate_id)!;
    row.item_name = String(result.candidate.item_name);
    row.quantity = Number(result.candidate.quantity);
  }
  for (const r of rows) {
    guard(r.item_name.trim().length > 0 && r.quantity >= 1, "CANDIDATE_INCOMPLETE", "Each confirmed item needs a name and quantity >= 1.", 422);
  }

  await db.query(
    "update ocr_candidates set status='confirmed', updated_by=$2, updated_at=now() where id = any($1::uuid[])",
    [uniqueIds, actor.id],
  );

  const confirmedRows = (
    await db.query("select * from ocr_candidates where id = any($1::uuid[]) order by sort_index asc", [uniqueIds])
  ).rows;

  await audit(db, actor, "ocr_candidates_confirmed", "ocr_jobs", jobId, {
    candidate_count: confirmedRows.length,
    media_id: job.media_id,
    storage_object_id: job.storage_object_id,
  });

  return {
    job_id: jobId,
    media_id: job.media_id,
    confirmed_candidates: confirmedRows,
  };
}

export async function adminTestOcrExtract(
  db: DB,
  actor: Actor,
  sessionHash: string,
  input: { bytes: Buffer; mime: string; provider_key?: string },
) {
  await requireStaffPermission(db, actor, "ocr.test_extract");
  await requireStaffMfa(db, actor, sessionHash, 15);
  guard(input.bytes.length > 0 && input.bytes.length <= 15_000_000, "FILE_INVALID", "Upload an image or PDF up to 15 MB.", 422);

  if (input.mime === "application/pdf" || isPdfBytes(input.bytes)) {
    validatePdfBytes(input.bytes);
  }

  const normalizedMime = isPdfBytes(input.bytes) ? "application/pdf" : input.mime;
  const { eligible, blockedReasons, totalConfiguredCount } = await prepareOrderedOcrProviders(db, {
    preferredProviderKey: input.provider_key,
    isTest: true,
  });
  guard(totalConfiguredCount > 0, "OCR_DISABLED", "No OCR engine is currently enabled.", 503);

  const { stage1, parsed, fallbackUsed, ledgerRecords } = await executePreparedOcrPipeline(
    input.bytes,
    normalizedMime,
    eligible,
    blockedReasons,
    !input.provider_key,
  );

  const jobId = uuid();
  const nextState = !stage1.ok ? "failed" : parsed.needs_review ? "needs_review" : "completed";
  const sanitizedError = stage1.error_message ? sanitizeOcrDiagnosticText(stage1.error_message) : null;
  const diagnostics = {
    attempts_ledger: ledgerRecords.map((r) => ({
      provider_key: r.provider_key,
      status: r.status,
      error_code: r.error_code ?? null,
      latency_ms: r.latency_ms ?? null,
    })),
    retries_used: stage1.retry_count,
    fallback_used: fallbackUsed,
    candidate_count: parsed.candidates.length,
    error_code: stage1.error_code ?? null,
    error_message: sanitizedError,
  };

  await db.query(
    `insert into ocr_jobs (
       id, org_id, requested_provider_key, file_sha256, file_mime, page_count, provider_key, fallback_provider_key,
       state, confidence, raw_text, raw_blocks, parsed_summary, warnings, error_code, error_message,
       latency_ms, cost_estimate_usd, diagnostics, attempts, is_test, created_by, started_at, completed_at, expires_at
     ) values ($1,null,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18::jsonb,1,true,$19,now(),now(), now() + interval '7 days')`,
    [
      jobId,
      input.provider_key ?? null,
      hash(input.bytes),
      normalizedMime,
      stage1.page_count,
      stage1.provider_key,
      fallbackUsed,
      nextState,
      stage1.avg_confidence,
      stage1.full_text,
      JSON.stringify(stage1.blocks),
      JSON.stringify({
        platform: parsed.platform,
        supplier_name: parsed.supplier_name,
        platform_order_no: parsed.platform_order_no,
        tracking_no: parsed.tracking_no,
        candidate_count: parsed.candidates.length,
      }),
      JSON.stringify(parsed.warnings),
      stage1.error_code ?? null,
      sanitizedError,
      stage1.latency_ms,
      stage1.cost_estimate_usd,
      JSON.stringify(diagnostics),
      actor.id,
    ],
  );

  if (stage1.ok) {
    await persistCandidatesForJob(db, jobId, null, parsed);
  }

  for (const rec of ledgerRecords) {
    await recordOcrUsageLedger(db, {
      provider_key: rec.provider_key,
      environment: rec.environment,
      job_id: jobId,
      org_id: null,
      purpose: "admin_test",
      billable_units: rec.billable_units,
      cost_estimate_usd: rec.cost_estimate_usd,
      status: rec.status,
      error_code: rec.error_code ?? null,
      latency_ms: rec.latency_ms ?? null,
      is_test: true,
      actor_id: actor.id,
    });
  }

  await recordIntegrationEvent(db, {
    provider_key: stage1.provider_key,
    environment: stage1.environment,
    event_kind: "ocr_executed",
    status: stage1.ok ? (parsed.needs_review ? "warn" : "ok") : "error",
    latency_ms: stage1.latency_ms,
    cost_estimate_usd: stage1.cost_estimate_usd,
    summary: `Admin test OCR (${stage1.provider_key}): ${nextState}, ${parsed.candidates.length} candidate(s), ${stage1.latency_ms}ms.`,
    actor_id: actor.id,
  });

  await audit(db, actor, "admin_test_ocr_extract", "ocr_jobs", jobId, {
    provider_key: stage1.provider_key,
    ok: stage1.ok,
    candidate_count: parsed.candidates.length,
  });

  return {
    job_id: jobId,
    provider_key: stage1.provider_key,
    fallback_provider_key: fallbackUsed,
    ok: stage1.ok,
    state: nextState,
    page_count: stage1.page_count,
    confidence: stage1.avg_confidence,
    latency_ms: stage1.latency_ms,
    raw_text: stage1.full_text,
    blocks: stage1.blocks,
    parsed_summary: parsed,
    candidates: parsed.candidates,
    warnings: parsed.warnings,
    error_code: stage1.error_code ?? null,
    error_message: sanitizedError,
  };
}

export async function adminListOcrJobs(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "ocr.read");
  return (
    await db.query(
      `select j.id, j.org_id, j.order_id, j.media_id, j.storage_object_id, j.purpose, j.requested_provider_key,
              j.file_mime, j.page_count, j.provider_key, j.fallback_provider_key, j.state, j.confidence,
              j.parsed_summary, j.warnings, j.error_code, j.error_message, j.latency_ms, j.cost_estimate_usd::text,
              j.diagnostics, j.attempts, j.is_test, j.created_at, j.completed_at, j.cancelled_at, j.expires_at,
              (select count(*)::int from ocr_candidates c where c.job_id = j.id) candidate_count
       from ocr_jobs j
       order by j.created_at desc
       limit 100`,
    )
  ).rows;
}

export async function adminOcrDiagnostics(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "ocr.diagnose");
  await ensureIntegrationProvidersSeeded(db);

  const providers = (
    await db.query<{
      provider_key: string;
      display_name: string;
      environment: EnvMode;
      lifecycle_state: string;
      enabled: boolean;
      priority: number;
      is_primary: boolean;
      is_fallback: boolean;
      health_status: string;
      last_checked_at: string | null;
      last_check_summary: string | null;
      last_error: string | null;
      config: Record<string, unknown>;
    }>(
      `select provider_key, display_name, environment, lifecycle_state, enabled, priority,
              is_primary, is_fallback, health_status, last_checked_at, last_check_summary, last_error, config
       from integration_providers
       where domain = 'ocr'
       order by priority asc, provider_key asc`,
    )
  ).rows;

  const usageRows = (
    await db.query<{
      provider_key: string;
      calls_today: number;
      calls_month: number;
      units_month: number;
      errors_24h: number;
      blocked_rate_limit_24h: number;
      blocked_budget_30d: number;
      fallbacks_24h: number;
      spend_month_usd: string;
      avg_latency_ms: number | null;
    }>(
      `select provider_key,
              count(*) filter (
                where usage_day = (now() AT TIME ZONE 'UTC')::date
                  and status in ('succeeded', 'needs_review', 'failed')
                  and is_test = false
              )::int as calls_today,
              count(*) filter (
                where usage_month = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
                  and status in ('succeeded', 'needs_review', 'failed')
                  and is_test = false
              )::int as calls_month,
              coalesce(sum(billable_units) filter (
                where usage_month = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
                  and status in ('succeeded', 'needs_review', 'failed')
                  and is_test = false
              ), 0)::int as units_month,
              count(*) filter (where created_at > now() - interval '24 hours' and status = 'failed')::int as errors_24h,
              count(*) filter (where created_at > now() - interval '24 hours' and status = 'blocked_rate_limit')::int as blocked_rate_limit_24h,
              count(*) filter (where created_at > now() - interval '30 days' and status = 'blocked_budget')::int as blocked_budget_30d,
              count(*) filter (where created_at > now() - interval '24 hours' and status = 'fallback_triggered')::int as fallbacks_24h,
              coalesce(sum(cost_estimate_usd) filter (
                where usage_month = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
                  and is_test = false
              ), 0)::text as spend_month_usd,
              round(avg(latency_ms) filter (where latency_ms is not null and latency_ms > 0))::int as avg_latency_ms
       from ocr_provider_usage_ledger
       group by provider_key`,
    )
  ).rows;
  const usageMap = new Map(usageRows.map((u) => [u.provider_key, u]));

  const queueCounts = await one<{
    queued: number;
    processing: number;
    failed_24h: number;
    needs_review: number;
    completed_24h: number;
  }>(
    db,
    `select
       count(*) filter (where state = 'queued')::int as queued,
       count(*) filter (where state = 'processing')::int as processing,
       count(*) filter (where state = 'failed' and created_at > now() - interval '24 hours')::int as failed_24h,
       count(*) filter (where state = 'needs_review')::int as needs_review,
       count(*) filter (where state = 'completed' and created_at > now() - interval '24 hours')::int as completed_24h
     from ocr_jobs`,
  );

  const errorBreakdown = (
    await db.query<{
      provider_key: string;
      error_code: string;
      count: number;
      last_seen_at: string;
    }>(
      `select provider_key, coalesce(error_code, 'UNKNOWN') as error_code, count(*)::int as count, max(created_at) as last_seen_at
       from ocr_provider_usage_ledger
       where created_at > now() - interval '7 days'
         and status in ('failed', 'blocked_budget', 'blocked_rate_limit')
       group by provider_key, coalesce(error_code, 'UNKNOWN')
       order by count desc, last_seen_at desc
       limit 25`,
    )
  ).rows;

  const recentFailures = (
    await db.query<{
      id: string;
      org_id: string | null;
      purpose: string;
      provider_key: string;
      fallback_provider_key: string | null;
      state: string;
      error_code: string | null;
      error_message: string | null;
      latency_ms: number | null;
      attempts: number;
      is_test: boolean;
      created_at: string;
    }>(
      `select id, org_id, purpose, provider_key, fallback_provider_key, state,
              error_code, error_message, latency_ms, attempts, is_test, created_at
       from ocr_jobs
       where state = 'failed'
       order by created_at desc
       limit 25`,
    )
  ).rows;

  const enabledProviders = providers.filter((p) => p.enabled);
  const calls24h = usageRows.reduce((s, r) => s + r.calls_today, 0);
  const errors24h = usageRows.reduce((s, r) => s + r.errors_24h, 0);
  const spendMonthUsd = Number(
    usageRows.reduce((s, r) => s + Number(r.spend_month_usd ?? 0), 0).toFixed(4),
  );

  return {
    summary: {
      ocr_available: enabledProviders.length > 0,
      manual_fallback_available: true,
      enabled_provider_count: enabledProviders.length,
      calls_today: calls24h,
      errors_24h: errors24h,
      spend_month_usd: spendMonthUsd,
      queue: queueCounts,
    },
    providers: providers.map((p) => {
      const u = usageMap.get(p.provider_key);
      return {
        provider_key: p.provider_key,
        display_name: p.display_name,
        environment: p.environment,
        lifecycle_state: p.lifecycle_state,
        enabled: p.enabled,
        priority: p.priority,
        is_primary: p.is_primary,
        is_fallback: p.is_fallback,
        health_status: p.health_status,
        last_checked_at: p.last_checked_at,
        last_check_summary: p.last_check_summary,
        last_error: p.last_error ? sanitizeOcrDiagnosticText(p.last_error) : null,
        limits: {
          daily_call_limit: Number(p.config?.daily_call_limit ?? 500),
          monthly_call_limit: Number(p.config?.monthly_call_limit ?? 10000),
          monthly_budget_usd: Number(p.config?.monthly_budget_usd ?? 0),
          max_concurrency: Number(p.config?.max_concurrency ?? 4),
          max_retries: Number(p.config?.max_retries ?? 1),
          timeout_ms: Number(p.config?.timeout_ms ?? 25000),
        },
        usage: {
          calls_today: u?.calls_today ?? 0,
          calls_month: u?.calls_month ?? 0,
          units_month: u?.units_month ?? 0,
          errors_24h: u?.errors_24h ?? 0,
          blocked_rate_limit_24h: u?.blocked_rate_limit_24h ?? 0,
          blocked_budget_30d: u?.blocked_budget_30d ?? 0,
          fallbacks_24h: u?.fallbacks_24h ?? 0,
          spend_month_usd: Number(u?.spend_month_usd ?? 0),
          avg_latency_ms: u?.avg_latency_ms ?? null,
        },
      };
    }),
    error_breakdown_7d: errorBreakdown,
    recent_failures: recentFailures.map((f) => ({
      ...f,
      error_message: f.error_message ? sanitizeOcrDiagnosticText(f.error_message) : null,
    })),
  };
}

export async function adminRetryOcrJob(db: DB, actor: Actor, sessionHash: string, jobId: string) {
  await requireStaffPermission(db, actor, "ocr.diagnose");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const row = await one<{ id: string; state: string; expires_at: string | null }>(
    db,
    "select id, state, expires_at from ocr_jobs where id=$1 for update",
    [jobId],
  );
  guard(!row.expires_at || new Date(row.expires_at).getTime() > Date.now(), "OCR_JOB_EXPIRED", "Expired OCR job cannot be retried.", 409);
  guard(["failed", "needs_review"].includes(row.state), "OCR_RETRY_NOT_ALLOWED", `Cannot retry OCR job in '${row.state}' state.`, 409);
  const hasConfirmed = (
    await db.query("select 1 from ocr_candidates where job_id=$1 and status='confirmed' limit 1", [jobId])
  ).rowCount;
  guard(!hasConfirmed, "CANDIDATES_ALREADY_CONFIRMED", "Confirmed OCR candidates already exist on this job.", 409);

  await db.query("update ocr_jobs set state='queued', error_code=null, error_message=null where id=$1", [jobId]);
  await audit(db, actor, "admin_ocr_job_retried", "ocr_jobs", jobId, { previous_state: row.state });
  return runOcrJob(db, jobId, { throwOnLimit: true });
}

export async function adminCancelOcrJob(
  db: DB,
  actor: Actor,
  sessionHash: string,
  jobId: string,
  reason: string,
) {
  await requireStaffPermission(db, actor, "ocr.diagnose");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const row = await one<{ id: string; state: string }>(
    db,
    "select id, state from ocr_jobs where id=$1 for update",
    [jobId],
  );
  guard(
    ["queued", "processing", "failed", "needs_review"].includes(row.state),
    "OCR_CANCEL_NOT_ALLOWED",
    `Cannot cancel OCR job in '${row.state}' state.`,
    409,
  );
  const cleanReason = sanitizeOcrDiagnosticText(reason);
  await db.query(
    `update ocr_jobs
     set state = 'canceled',
         error_code = coalesce(error_code, 'OCR_JOB_CANCELLED'),
         error_message = $2,
         cancelled_by = $3,
         cancelled_at = now()
     where id = $1`,
    [jobId, cleanReason, actor.id],
  );
  await db.query(
    `update outbox_events set processed_at = coalesce(processed_at, now())
     where type = 'ocr.extract' and payload->>'job_id' = $1 and processed_at is null`,
    [jobId],
  );
  await audit(db, actor, "admin_ocr_job_cancelled", "ocr_jobs", jobId, {
    previous_state: row.state,
    reason: cleanReason,
  });
  return getOcrJobRaw(db, jobId);
}

export async function cleanupExpiredOcrJobs(db: DB) {
  const { rows: expiredTest } = await db.query<{ id: string }>(
    `delete from ocr_jobs where is_test = true and expires_at is not null and expires_at < now() returning id`,
  );
  const { rowCount: redactedCount } = await db.query(
    `update ocr_jobs
     set raw_text = null, raw_blocks = '[]'::jsonb
     where is_test = false and expires_at is not null and expires_at < now() and raw_text is not null`,
  );
  return { cleaned: expiredTest.length + (redactedCount ?? 0) };
}
