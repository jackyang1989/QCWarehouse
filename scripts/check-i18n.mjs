#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FIXED_I18N_RESOURCES } from "../packages/core/i18n/messages";
import { validateFixedResourceBundle } from "../packages/core/locale-contract";
import { PUBLIC_ROUTE_SEO_KEYS, PUBLIC_ROUTE_SEO_ZH_KEYS } from "../app/public-seo";

const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_OR_DIGIT_RE = /[A-Za-z0-9]/;
const PAGE_STUB_RE = /\b(TODO|TBD|FIXME|Lorem ipsum)\b|\?\?\?/;

const GUARDED_BILINGUAL_PAGES = [
  { path: "app/warehouse-mobile.tsx", contract: "useLocale" },
  { path: "app/admin-shipping-rates.tsx", contract: "useLocale" },
  { path: "app/audit-desk.tsx", contract: "useLocale" },
  { path: "app/admin-dispatch.tsx", contract: "useLocale" },
  { path: "app/admin-reconciliation.tsx", contract: "useLocale" },
  { path: "app/admin-payments-hub.tsx", contract: "useLocale" },
  { path: "app/admin-equipment.tsx", contract: "ctxProp" },
  { path: "app/admin-device-history.tsx", contract: "ctxProp" },
  { path: "app/mobile-capture-pairing.tsx", contract: "useLocale" },
  { path: "app/ai-reservation-evidence-actions.tsx", contract: "copyProp" },
  { path: "app/admin-customers.tsx", contract: "useLocale" },
  { path: "app/admin-integrations.tsx", contract: "useLocale" },
  { path: "app/admin-capture-verification.tsx", contract: "useLocale" },
  { path: "app/admin-capacity-sla.tsx", contract: "useLocale" },
  { path: "app/admin-config-inventory.tsx", contract: "useLocale" },
  { path: "app/admin-storage.tsx", contract: "useLocale" },
  { path: "app/admin-orders.tsx", contract: "useLocale" },
  { path: "app/admin-measurement-templates.tsx", contract: "useLocale" },
  { path: "app/admin-label-templates.tsx", contract: "useLocale" },
  { path: "app/admin-cost-margin.tsx", contract: "useLocale" },
  { path: "app/admin-capture-channels.tsx", contract: "useLocale" },
  { path: "app/storage-desk.tsx", contract: "useLocale" },
  { path: "app/operations-desk.tsx", contract: "useLocale" },
  { path: "app/admin-receivables-billing.tsx", contract: "useLocale" },
  { path: "app/admin-media.tsx", contract: "useLocale" },
  { path: "app/admin-exceptions.tsx", contract: "useLocale" },
  { path: "app/admin-backups.tsx", contract: "useLocale" },
  { path: "app/admin-monitoring.tsx", contract: "useLocale" },
  { path: "app/admin-privacy-desk.tsx", contract: "useLocale" },
  { path: "app/admin/setup/desk.tsx", contract: "useLocale" },
  { path: "app/ai-reservation-review.tsx", contract: "useLocale" },
  { path: "app/bilingual-editor.tsx", contract: "useLocale" },
  { path: "app/category-localization.tsx", contract: "useLocale" },
  { path: "app/customer-billing-obligations.tsx", contract: "useLocale" },
  { path: "app/customer-instructions.tsx", contract: "useLocale" },
  { path: "app/customer-order-exception.tsx", contract: "useLocale" },
  { path: "app/customer-shipment-receipt.tsx", contract: "copyProp" },
  { path: "app/customer-shipments.tsx", contract: "useLocale" },
  { path: "app/evidence-photo-editor.tsx", contract: "useLocale" },
  { path: "app/mobile-barcode-camera.tsx", contract: "useLocale" },
  { path: "app/operation-notes.tsx", contract: "useLocale" },
  { path: "app/pc-capture-console.tsx", contract: "useLocale" },
  { path: "app/pickup-appointments.tsx", contract: "useLocale" },
  { path: "app/pre-report-exits.tsx", contract: "useLocale" },
  { path: "app/public-contact-widget.tsx", contract: "useLocale" },
  { path: "app/public-pay-client.tsx", contract: "useLocale" },
  { path: "app/report-verify-client.tsx", contract: "useLocale" },
  { path: "app/send-items-bindings.tsx", contract: "useLocale" },
  { path: "app/structure-questions.tsx", contract: "useLocale" },
  { path: "app/warehouse-paid-scope-recovery.tsx", contract: "useLocale" },
  { path: "app/warehouse-pickup.tsx", contract: "useLocale" },
  { path: "app/waybill-correction.tsx", contract: "useLocale" },
  { path: "app/warehouse-compare-putaway.tsx", contract: "useLocale" },
  { path: "app/admin-report-templates.tsx", contract: "useLocale" },
  { path: "app/admin-knowledge.tsx", contract: "useLocale" },
  { path: "app/admin-instructions.tsx", contract: "useLocale" },
  { path: "app/admin-ocr.tsx", contract: "useLocale" },
  { path: "app/warehouse-packing.tsx", contract: "useLocale" },
  { path: "app/warehouse-dispatch-desk.tsx", contract: "useLocale" },
  { path: "app/scope-review.tsx", contract: "useLocale" },
  { path: "app/admin-translations.tsx", contract: "useLocale" },
  { path: "app/admin-ai.tsx", contract: "useLocale" },
  { path: "app/admin-storage-policy.tsx", contract: "useLocale" },
  { path: "app/admin-staff-roles.tsx", contract: "useLocale" },
  { path: "app/warehouse-shift-handover.tsx", contract: "useLocale" },
  { path: "app/customer-manual-quotes.tsx", contract: "useLocale" },
  { path: "app/customer-support.tsx", contract: "useLocale" },
  { path: "app/customer-product-history.tsx", contract: "useLocale" },
  { path: "app/customer-payments.tsx", contract: "useLocale" },
  { path: "app/admin-facilities.tsx", contract: "useLocale" },
  { path: "app/admin-region-desk.tsx", contract: "useLocale" },
  { path: "app/admin-staff-desk.tsx", contract: "useLocale" },
  { path: "app/admin-website.tsx", contract: "useLocale" },
  { path: "app/admin-whatsapp-desk.tsx", contract: "useLocale" },
  { path: "app/admin-golden-desk.tsx", contract: "useLocale" },
  { path: "app/public-inquiry.tsx", contract: "useLocale" },
  { path: "app/public-report-desk.tsx", contract: "useLocale" },
  { path: "app/public-storage-policy.tsx", contract: "useLocale" },
  { path: "app/public-shipping-calculator.tsx", contract: "useLocale" },
  { path: "app/report-sharing.tsx", contract: "useLocale" },
  { path: "app/report-facts-panel.tsx", contract: "useLocale" },
  { path: "app/translation-comparison.tsx", contract: "useLocale" },
  { path: "app/support-operator.tsx", contract: "useLocale" },
  { path: "app/notifications.tsx", contract: "useLocale" },
  { path: "app/chrome.tsx", contract: "useLocale" },
  { path: "app/warehouse-inspection-workbench.tsx", contract: "useLocale" },
  { path: "app/customer-cart.tsx", contract: "useLocale" },
  { path: "app/public-estimator.tsx", contract: "useLocale" },
  { path: "app/ticket-desk.tsx", contract: "useLocale" },
  { path: "app/capture-browser-photo.tsx", contract: "useLocale" },
  { path: "app/admin-pricing.tsx", contract: "useLocale" },
  { path: "app/admin-finance.tsx", contract: "useLocale" },
  { path: "app/warehouse-receiving.tsx", contract: "useLocale" },
  { path: "app/report-desk.tsx", contract: "useLocale" },
  { path: "app/public-manual-quote.tsx", contract: "useLocale" },
  { path: "app/admin-operations.tsx", contract: "useLocale" },
  { path: "app/not-found.tsx", contract: "useLocale" },
  { path: "app/portal.tsx", contract: "useLocale" },
  { path: "app/warehouse-sampling.tsx", contract: "useLocale" },
  { path: "app/admin-inquiries.tsx", contract: "useLocale" },
  { path: "app/customer-size-chart-panel.tsx", contract: "useLocale" },
  { path: "app/staff.tsx", contract: "useLocale" },
  { path: "app/page.tsx", contract: "serverLocale" },
];

function stripCommentsPreserveLines(source) {
  const out = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < source.length) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipStringOrTemplate(source, i);
      out.push(source.slice(i, end));
      i = end;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function skipStringOrTemplate(source, start) {
  const quote = source[start];
  if (quote === '"' || quote === "'") {
    let i = start + 1;
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "\n") {
        return start + 1;
      }
      if (c === quote) {
        return i + 1;
      }
      i += 1;
    }
    return start + 1;
  }
  if (quote === "`") {
    let i = start + 1;
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "$" && source[i + 1] === "{") {
        i += 2;
        let depth = 1;
        while (i < source.length && depth > 0) {
          const ic = source[i];
          if (ic === '"' || ic === "'" || ic === "`") {
            i = skipStringOrTemplate(source, i);
            continue;
          }
          if (ic === "{") depth += 1;
          else if (ic === "}") depth -= 1;
          i += 1;
        }
        continue;
      }
      if (c === "`") {
        return i + 1;
      }
      i += 1;
    }
    return source.length;
  }
  return start + 1;
}

function extractBalancedDelimited(source, openIdx, openChar, closeChar) {
  let i = openIdx + 1;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const parts = [];
  let partStart = i;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipStringOrTemplate(source, i);
      continue;
    }
    if (c === closeChar && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(source.slice(partStart, i).trim());
      return { endIdx: i + 1, parts };
    }
    if (c === "," && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(source.slice(partStart, i).trim());
      partStart = i + 1;
    } else if (c === "(") paren += 1;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (c === "[") bracket += 1;
    else if (c === "]") bracket = Math.max(0, bracket - 1);
    else if (c === "{") brace += 1;
    else if (c === "}") brace = Math.max(0, brace - 1);
    i += 1;
  }
  return null;
}

function extractStaticStringContent(expr) {
  const trimmed = expr.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1).replace(/\$\{[^}]*\}/g, " ");
  }
  return null;
}

function isBilingualPair(arg0, arg1) {
  if (!arg0 || !arg1) return false;
  const text0 = extractStaticStringContent(arg0) ?? arg0;
  const text1 = extractStaticStringContent(arg1) ?? arg1;
  if (!text0.trim() || !text1.trim()) return false;
  const hasCjk0 = CJK_RE.test(text0);
  const hasCjk1 = CJK_RE.test(text1);
  if (hasCjk0 && !hasCjk1) return LATIN_OR_DIGIT_RE.test(text1);
  if (hasCjk1 && !hasCjk0) return LATIN_OR_DIGIT_RE.test(text0);
  if (!hasCjk0 && !hasCjk1) return true;
  return false;
}

function blankSpans(source, spans) {
  const chars = Array.from(source);
  for (const [start, end] of spans) {
    for (let i = start; i < end && i < chars.length; i += 1) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  }
  return chars.join("");
}

function scanGuardedBilingualPage(relPath, contract) {
  const raw = readFileSync(resolve(relPath), "utf8");
  const stripped = stripCommentsPreserveLines(raw);
  const issues = [];

  if (contract === "useLocale" && !/\buseLocale\s*\(/.test(stripped)) {
    issues.push({ line: 1, kind: "missing_locale_hook", snippet: "Expected useLocale() call" });
  } else if (
    contract === "ctxProp" &&
    !/\bctx\.l\b|\{\s*[^}]*\bl\b[^}]*\}\s*=\s*ctx\b/.test(stripped)
  ) {
    issues.push({ line: 1, kind: "missing_ctx_l", snippet: "Expected ctx.l localization helper" });
  } else if (contract === "copyProp" && !/\bcopy\s*\(/.test(stripped)) {
    issues.push({ line: 1, kind: "missing_copy_prop", snippet: "Expected copy() localization prop" });
  } else if (
    contract === "serverLocale" &&
    !/\b(?:resolveAccountLocalePreferences|homeLocale)\s*\(/.test(stripped)
  ) {
    issues.push({ line: 1, kind: "missing_server_locale", snippet: "Expected server locale resolution" });
  }

  const lines = stripped.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (PAGE_STUB_RE.test(lines[idx])) {
      issues.push({ line: idx + 1, kind: "stub_text", snippet: lines[idx].trim().slice(0, 120) });
    }
  }

  const localizedSpans = [];

  // 1. Bilingual helper calls: copy(zh, en), say(zh, en), tr(zh, en), t(zh, en), ctx.l(zh, en), l(zh, en)
  const callRe = /(?:\b(?:copy|say|tr|t|l)\s*\(|\bctx\.l\s*\()/g;
  for (const match of stripped.matchAll(callRe)) {
    const openIdx = match.index + match[0].length - 1;
    const parsed = extractBalancedDelimited(stripped, openIdx, "(", ")");
    if (!parsed || parsed.parts.length < 2) continue;
    if (isBilingualPair(parsed.parts[0], parsed.parts[1])) {
      localizedSpans.push([match.index, parsed.endIdx]);
    }
  }

  // 2. Bilingual tuple arrays: [code, zh, en] or [zh, en]
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringOrTemplate(stripped, i) - 1;
      continue;
    }
    if (ch === "[") {
      const parsed = extractBalancedDelimited(stripped, i, "[", "]");
      if (parsed && parsed.parts.length >= 2 && parsed.parts.length <= 4) {
        const stringContents = parsed.parts.map(extractStaticStringContent);
        const hasCjkItem = stringContents.some((s) => s !== null && CJK_RE.test(s));
        const hasEnItem = stringContents.some(
          (s) => s !== null && !CJK_RE.test(s) && LATIN_OR_DIGIT_RE.test(s),
        );
        if (hasCjkItem && hasEnItem) {
          localizedSpans.push([i, parsed.endIdx]);
          i = parsed.endIdx - 1;
        }
      }
    }
  }

  // 3. Bilingual object pairs with *_zh + *_en or zh + en (e.g. { code: "...", label_zh: "...", label_en: "..." } or { zh: "...", en: "..." })
  const objPairRe = /\b([a-zA-Z0-9_]*_zh|zh)\s*:\s*(["'`])/g;
  for (const match of stripped.matchAll(objPairRe)) {
    const enKey = match[1] === "zh" ? "en" : match[1].replace(/_zh$/, "_en");
    const valStart = match.index + match[0].length - 1;
    const valEnd = skipStringOrTemplate(stripped, valStart);
    const windowAfter = stripped.slice(valEnd, Math.min(stripped.length, valEnd + 240));
    if (new RegExp(`\\b${enKey}\\s*:\\s*["'\`]`).test(windowAfter)) {
      localizedSpans.push([valStart, valEnd]);
    }
  }

  // 3b. BizTagEntry object pairs: label: "..." with labelEn: "..."
  const bizLabelRe = /\blabel\s*:\s*(["'`])/g;
  for (const match of stripped.matchAll(bizLabelRe)) {
    const valStart = match.index + match[0].length - 1;
    const valEnd = skipStringOrTemplate(stripped, valStart);
    const windowAfter = stripped.slice(valEnd, Math.min(stripped.length, valEnd + 240));
    if (/\blabelEn\s*:\s*["'`]/.test(windowAfter)) {
      localizedSpans.push([valStart, valEnd]);
    }
  }

  // 4. Bilingual ternaries: isZh ? zh : en, zh ? zh : en, or locale === "zh-CN" ? zh : en
  const ternaryRe = /(?:\b(?:isZh|zh)|\blocale\s*(?:===|!==)\s*["']zh-CN["'])\s*\?/g;
  for (const match of stripped.matchAll(ternaryRe)) {
    let i = match.index + match[0].length;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let colonIdx = -1;
    while (i < stripped.length) {
      const c = stripped[i];
      if (c === '"' || c === "'" || c === "`") {
        i = skipStringOrTemplate(stripped, i);
        continue;
      }
      if (c === ":" && paren === 0 && bracket === 0 && brace === 0) {
        colonIdx = i;
        break;
      }
      if (c === "(") paren += 1;
      else if (c === ")") {
        if (paren === 0) break;
        paren -= 1;
      } else if (c === "[") bracket += 1;
      else if (c === "]") {
        if (bracket === 0) break;
        bracket -= 1;
      } else if (c === "{") brace += 1;
      else if (c === "}") {
        if (brace === 0) break;
        brace -= 1;
      }
      i += 1;
    }
    if (colonIdx !== -1) {
      let j = colonIdx + 1;
      let p2 = 0;
      let b2 = 0;
      let c2 = 0;
      while (j < stripped.length) {
        const c = stripped[j];
        if (c === '"' || c === "'" || c === "`") {
          j = skipStringOrTemplate(stripped, j);
          continue;
        }
        if ((c === "," || c === ";" || c === ")" || c === "]" || c === "}") && p2 === 0 && b2 === 0 && c2 === 0) {
          break;
        }
        if (c === "(") p2 += 1;
        else if (c === ")") p2 = Math.max(0, p2 - 1);
        else if (c === "[") b2 += 1;
        else if (c === "]") b2 = Math.max(0, b2 - 1);
        else if (c === "{") c2 += 1;
        else if (c === "}") c2 = Math.max(0, c2 - 1);
        j += 1;
      }
      const leftExpr = stripped.slice(match.index + match[0].length, colonIdx).trim();
      const rightExpr = stripped.slice(colonIdx + 1, j).trim();
      if (isBilingualPair(leftExpr, rightExpr)) {
        localizedSpans.push([match.index, j]);
      }
    }
  }

  const scrubbed = blankSpans(stripped, localizedSpans);
  const scrubbedLines = scrubbed.split("\n");
  for (let idx = 0; idx < scrubbedLines.length; idx += 1) {
    if (CJK_RE.test(scrubbedLines[idx])) {
      issues.push({
        line: idx + 1,
        kind: "unbranched_cjk",
        snippet: scrubbedLines[idx].trim().slice(0, 120),
      });
    }
  }

  return issues;
}

const seen = new Set();
const duplicates = [];
const stubHits = [];
const stubPattern = /\b(TODO|TBD|FIXME)\b|\?\?\?/;

for (const entry of FIXED_I18N_RESOURCES) {
  if (seen.has(entry.key)) {
    duplicates.push(entry.key);
  }
  seen.add(entry.key);
  for (const [loc, text] of Object.entries(entry.values)) {
    if (typeof text === "string" && stubPattern.test(text)) {
      stubHits.push({ key: entry.key, locale: loc, text });
    }
  }
}

const bundleCheck = validateFixedResourceBundle(FIXED_I18N_RESOURCES);
const missingSeoZh = PUBLIC_ROUTE_SEO_KEYS.filter((k) => !PUBLIC_ROUTE_SEO_ZH_KEYS.includes(k));
const extraSeoZh = PUBLIC_ROUTE_SEO_ZH_KEYS.filter((k) => !PUBLIC_ROUTE_SEO_KEYS.includes(k));

const guardedPageFailures = [];
for (const entry of GUARDED_BILINGUAL_PAGES) {
  const issues = scanGuardedBilingualPage(entry.path, entry.contract);
  if (issues.length > 0) {
    guardedPageFailures.push({ path: entry.path, issues });
  }
}

if (
  duplicates.length > 0 ||
  stubHits.length > 0 ||
  !bundleCheck.ok ||
  missingSeoZh.length > 0 ||
  extraSeoZh.length > 0 ||
  guardedPageFailures.length > 0
) {
  console.error("i18n CI check FAILED:", JSON.stringify({
    duplicates,
    stubHits,
    missingKeys: bundleCheck.missingKeys,
    placeholderMismatches: bundleCheck.placeholderMismatches,
    missingSeoZh,
    extraSeoZh,
    guardedPageFailures,
  }, null, 2));
  process.exit(1);
}

console.log(
  `i18n CI check OK: ${FIXED_I18N_RESOURCES.length} fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, ${PUBLIC_ROUTE_SEO_KEYS.length} SEO routes paired, ${GUARDED_BILINGUAL_PAGES.length} guarded bilingual pages clean).`,
);
