import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { guard } from "./common";

export type LayoutBlock = {
  id: string;
  type: "text" | "barcode_128" | "qr" | "badge" | "divider";
  field: string;
  label?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  font_size?: number;
  bold?: boolean;
  align?: "left" | "center" | "right";
  overflow?: "truncate" | "wrap" | "clip";
  max_chars?: number;
};

export type ThermalTemplateSpec = {
  width_mm: number;
  height_mm: number;
  gap_mm: number;
  dpi: number;
  copies: number;
  barcode_format: "CODE_128B" | "QR" | "CODE_128B_AND_QR";
  layout_blocks: LayoutBlock[];
  is_test?: boolean;
};

export type ThermalItemPayload = {
  seq_no: number;
  entity_code: string;
  label_serial: string;
  qr_payload: string;
  fields: Record<string, string>;
};

export type BridgeDispatchPayload = {
  job_id: string;
  job_no: string;
  device_id: string;
  warehouse_id: string | null;
  workstation_id: string | null;
  whitelisted_printer_name: string;
  protocol: string;
  dpi: number;
  copies: number;
  payload_sha256: string;
  nonce: string;
  exp: number;
};

/**
 * Enforce strict loopback-only endpoint policy for the local print bridge so the
 * server cannot be tricked into scanning arbitrary LAN/cloud targets.
 */
export function validateLocalBridgeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    guard(false, "PRINT_BRIDGE_ENDPOINT_INVALID", "Print bridge endpoint must be a valid loopback URL (127.0.0.1 or localhost).", 422);
  }
  guard(
    parsed!.protocol === "http:" || parsed!.protocol === "https:",
    "PRINT_BRIDGE_ENDPOINT_INVALID",
    "Print bridge endpoint must use http:// or https:// on loopback.",
    422,
  );
  const host = parsed!.hostname.toLowerCase();
  guard(
    host === "127.0.0.1" || host === "localhost",
    "PRINT_BRIDGE_ENDPOINT_INVALID",
    "Print bridge endpoint hostname is restricted to 127.0.0.1 or localhost.",
    422,
  );
  const port = Number(parsed!.port);
  guard(
    Number.isInteger(port) && port >= 1024 && port <= 65535,
    "PRINT_BRIDGE_ENDPOINT_INVALID",
    "Print bridge endpoint requires an explicit unprivileged port (1024-65535).",
    422,
  );
  guard(
    !parsed!.username && !parsed!.password && (parsed!.pathname === "" || parsed!.pathname === "/") && !parsed!.search && !parsed!.hash,
    "PRINT_BRIDGE_ENDPOINT_INVALID",
    "Print bridge endpoint must be a bare base URL without credentials, paths, or query parameters.",
    422,
  );
  return `${parsed!.protocol}//${host}:${port}`;
}

export function mmToDots(mm: number, dpi: number): number {
  return Math.max(1, Math.round((mm * dpi) / 25.4));
}

/**
 * Strip ZPL/TSPL control delimiters (^, ~, double-quote, backslash, control chars)
 * so untrusted SKU/title text can never inject raw printer directives.
 */
export function sanitizeThermalText(raw: string, maxChars = 64): string {
  const cleaned = String(raw ?? "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[\^~"\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, Math.max(1, maxChars));
}

function resolveBlockText(block: LayoutBlock, item: ThermalItemPayload, isTest?: boolean): string {
  if (block.field === "entity_code") return sanitizeThermalText(item.entity_code, block.max_chars ?? 48);
  if (block.field === "qr_payload") return sanitizeThermalText(item.qr_payload || item.entity_code, 78);
  const val = item.fields[block.field] ?? "";
  const text = sanitizeThermalText(val, block.max_chars ?? 48);
  if (isTest && block.id === "hdr") {
    return sanitizeThermalText(`TEST ONLY ${text || item.entity_code}`, block.max_chars ?? 48);
  }
  return text;
}

export function generateZplCommands(spec: ThermalTemplateSpec, items: ThermalItemPayload[]): string {
  const pw = mmToDots(spec.width_mm, spec.dpi);
  const ll = mmToDots(spec.height_mm, spec.dpi);
  const copies = Math.max(1, Math.min(20, Math.round(spec.copies || 1)));
  const moduleDots = spec.dpi >= 300 ? 3 : 2;
  const qrMag = spec.dpi >= 300 ? 5 : 4;

  const chunks: string[] = [];
  for (const item of items) {
    const lines: string[] = [
      "^XA",
      `^CI28`,
      `^PW${pw}`,
      `^LL${ll}`,
      "^LH0,0",
      `^FX SERIAL:${sanitizeThermalText(item.label_serial, 48)}`,
    ];
    if (spec.is_test) {
      lines.push(`^FO${mmToDots(2, spec.dpi)},${mmToDots(1, spec.dpi)}^A0N,18,18^FDTEST-NOT-FOR-PRODUCTION^FS`);
    }
    for (const b of spec.layout_blocks) {
      const x = mmToDots(b.x, spec.dpi);
      const y = mmToDots(b.y, spec.dpi);
      const h = mmToDots(b.h, spec.dpi);
      if (b.type === "text" || b.type === "badge") {
        const text = resolveBlockText(b, item, spec.is_test);
        if (!text) continue;
        const fontPx = Math.max(14, Math.min(44, Math.round(((b.font_size ?? 9) * spec.dpi) / 72)));
        lines.push(`^FO${x},${y}^A0N,${fontPx},${Math.round(fontPx * 0.9)}^FD${text}^FS`);
      } else if (b.type === "barcode_128" && spec.barcode_format !== "QR") {
        const payload = sanitizeThermalText(item.entity_code, 48);
        if (!payload) continue;
        const barH = Math.max(24, Math.min(ll - y - 16, h));
        lines.push(`^FO${x},${y}^BY${moduleDots},2.5,${barH}^BCN,${barH},N,N,N^FD${payload}^FS`);
      } else if (b.type === "qr" && spec.barcode_format !== "CODE_128B") {
        const qrPayload = sanitizeThermalText(item.qr_payload || item.entity_code, 78);
        if (!qrPayload) continue;
        lines.push(`^FO${x},${y}^BQN,2,${qrMag}^FDMA,${qrPayload}^FS`);
      }
    }
    lines.push(`^PQ${copies},0,1,Y`);
    lines.push("^XZ");
    chunks.push(lines.join("\n"));
  }
  return chunks.join("\n");
}

export function generateTsplCommands(spec: ThermalTemplateSpec, items: ThermalItemPayload[]): string {
  const copies = Math.max(1, Math.min(20, Math.round(spec.copies || 1)));
  const chunks: string[] = [];
  for (const item of items) {
    const lines: string[] = [
      `SIZE ${Number(spec.width_mm)} mm, ${Number(spec.height_mm)} mm`,
      `GAP ${Number(spec.gap_mm ?? 2)} mm, 0 mm`,
      "DIRECTION 1,0",
      "REFERENCE 0,0",
      "CLS",
      `; SERIAL=${sanitizeThermalText(item.label_serial, 48)}`,
    ];
    for (const b of spec.layout_blocks) {
      const x = mmToDots(b.x, spec.dpi);
      const y = mmToDots(b.y, spec.dpi);
      const h = mmToDots(b.h, spec.dpi);
      if (b.type === "text" || b.type === "badge") {
        const text = resolveBlockText(b, item, spec.is_test);
        if (!text) continue;
        lines.push(`TEXT ${x},${y},"TSS24.BF2",0,1,1,"${text}"`);
      } else if (b.type === "barcode_128" && spec.barcode_format !== "QR") {
        const payload = sanitizeThermalText(item.entity_code, 48);
        if (!payload) continue;
        const barH = Math.max(24, h);
        const narrow = spec.dpi >= 300 ? 3 : 2;
        lines.push(`BARCODE ${x},${y},"128",${barH},0,0,${narrow},${narrow},"${payload}"`);
      } else if (b.type === "qr" && spec.barcode_format !== "CODE_128B") {
        const qrPayload = sanitizeThermalText(item.qr_payload || item.entity_code, 78);
        if (!qrPayload) continue;
        const cellWidth = spec.dpi >= 300 ? 5 : 4;
        lines.push(`QRCODE ${x},${y},L,${cellWidth},A,0,"${qrPayload}"`);
      }
    }
    lines.push(`PRINT 1,${copies}`);
    chunks.push(lines.join("\n"));
  }
  return chunks.join("\n");
}

export function canonicalBridgeTicketMessage(payload: BridgeDispatchPayload): string {
  return JSON.stringify({
    job_id: payload.job_id,
    job_no: payload.job_no,
    device_id: payload.device_id,
    warehouse_id: payload.warehouse_id,
    workstation_id: payload.workstation_id,
    whitelisted_printer_name: payload.whitelisted_printer_name,
    protocol: payload.protocol,
    dpi: payload.dpi,
    copies: payload.copies,
    payload_sha256: payload.payload_sha256,
    nonce: payload.nonce,
    exp: payload.exp,
  });
}

export function signBridgeDispatchTicket(secret: string, payload: BridgeDispatchPayload): string {
  return createHmac("sha256", secret).update(canonicalBridgeTicketMessage(payload)).digest("hex");
}

export function verifyBridgeDispatchTicket(
  secret: string,
  payload: BridgeDispatchPayload,
  signatureHex: string,
  nowMs = Date.now(),
): { ok: boolean; errorCode?: string; message?: string } {
  if (!secret || !signatureHex) {
    return { ok: false, errorCode: "BRIDGE_AUTH_FAILED", message: "Missing bridge signature or secret." };
  }
  if (!Number.isFinite(payload.exp) || payload.exp * 1000 < nowMs) {
    return { ok: false, errorCode: "BRIDGE_TICKET_EXPIRED", message: "Print dispatch ticket has expired." };
  }
  const expected = signBridgeDispatchTicket(secret, payload);
  const a = Buffer.from(expected, "hex");
  let b: Buffer;
  try {
    b = Buffer.from(signatureHex.trim(), "hex");
  } catch {
    return { ok: false, errorCode: "BRIDGE_AUTH_FAILED", message: "Malformed bridge HMAC signature." };
  }
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, errorCode: "BRIDGE_AUTH_FAILED", message: "Invalid bridge dispatch HMAC signature." };
  }
  return { ok: true };
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
