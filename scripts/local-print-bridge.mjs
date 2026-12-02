import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function canonicalBridgeMessage(payload) {
  return JSON.stringify({
    job_id: payload.job_id,
    job_no: payload.job_no,
    device_id: payload.device_id,
    warehouse_id: payload.warehouse_id ?? null,
    workstation_id: payload.workstation_id ?? null,
    whitelisted_printer_name: payload.whitelisted_printer_name,
    protocol: payload.protocol,
    dpi: Number(payload.dpi),
    copies: Number(payload.copies),
    payload_sha256: payload.payload_sha256,
    nonce: payload.nonce,
    exp: Number(payload.exp),
  });
}

function verifySignature(secret, payload, sigHex) {
  if (!secret || !sigHex || !payload) return { ok: false, code: "BRIDGE_AUTH_FAILED", message: "Missing secret, payload, or signature." };
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) * 1000 < Date.now()) {
    return { ok: false, code: "BRIDGE_TICKET_EXPIRED", message: "Bridge dispatch ticket expired." };
  }
  const expected = createHmac("sha256", secret).update(canonicalBridgeMessage(payload)).digest("hex");
  const a = Buffer.from(expected, "hex");
  let b;
  try {
    b = Buffer.from(String(sigHex).trim(), "hex");
  } catch {
    return { ok: false, code: "BRIDGE_AUTH_FAILED", message: "Invalid HMAC signature encoding." };
  }
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, code: "BRIDGE_AUTH_FAILED", message: "HMAC dispatch signature mismatch." };
  }
  return { ok: true };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

/**
 * Creates a strictly loopback-scoped, HMAC-authenticated Local Print Bridge server.
 * Security guarantees:
 * - Binds strictly to 127.0.0.1 (cannot proxy or relay arbitrary remote/LAN network requests)
 * - No shell execution, no arbitrary file paths, no arbitrary command execution
 * - Verifies HMAC-SHA256 dispatch ticket + expiration + anti-replay nonce + SHA-256 payload digest + printer whitelist
 */
export function createLocalPrintBridgeServer(options = {}) {
  const secret = options.secret ?? process.env.QCW_PRINT_BRIDGE_SECRET ?? "";
  const whitelistedPrinters = new Set(
    (options.whitelistedPrinters ?? (process.env.QCW_PRINT_WHITELIST ?? "").split(","))
      .map((s) => String(s).trim())
      .filter(Boolean),
  );
  const driverMode = options.driverMode ?? process.env.QCW_BRIDGE_PRINT_DRIVER ?? "virtual";
  const bridgeVersion = options.version ?? "1.0.0";
  const seenNonces = new Map();
  const printReceipts = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "qcw-local-print-bridge",
        version: bridgeVersion,
        driver_mode: driverMode,
        whitelist_configured: whitelistedPrinters.size > 0,
        whitelisted_printers: [...whitelistedPrinters],
        receipt_count: printReceipts.length,
      });
      return;
    }

    if (req.method !== "POST" || url.pathname !== "/print") {
      sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Endpoint not supported on local print bridge." } });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > 4 * 1024 * 1024) {
        sendJson(res, 413, { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "Print payload exceeds 4MB limit." } });
        return;
      }
      chunks.push(chunk);
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "INVALID_JSON", message: "Invalid JSON body." } });
      return;
    }

    const ticket = body?.ticket;
    const sig = req.headers["x-qcw-bridge-signature"] ?? body?.signature;
    const rawCommandPayload = String(body?.command_payload ?? "");

    const authCheck = verifySignature(secret, ticket, sig);
    if (!authCheck.ok) {
      sendJson(res, 403, { ok: false, error: { code: authCheck.code, message: authCheck.message } });
      return;
    }

    // Prune expired nonces and reject replays
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [n, exp] of seenNonces) {
      if (exp < nowSec) seenNonces.delete(n);
    }
    if (!ticket.nonce || seenNonces.has(ticket.nonce)) {
      sendJson(res, 409, { ok: false, error: { code: "BRIDGE_NONCE_REPLAYED", message: "Print ticket nonce already consumed." } });
      return;
    }

    const printerName = String(ticket.whitelisted_printer_name ?? "").trim();
    if (!printerName || !whitelistedPrinters.has(printerName)) {
      sendJson(res, 403, {
        ok: false,
        error: { code: "PRINTER_NOT_WHITELISTED", message: `Printer '${printerName}' is not in bridge whitelist.` },
      });
      return;
    }

    const actualSha256 = createHash("sha256").update(rawCommandPayload).digest("hex");
    if (actualSha256 !== ticket.payload_sha256) {
      sendJson(res, 422, {
        ok: false,
        error: { code: "PAYLOAD_CHECKSUM_MISMATCH", message: "Command payload SHA-256 mismatch." },
      });
      return;
    }

    seenNonces.set(ticket.nonce, Number(ticket.exp) + 60);

    if (driverMode === "cups") {
      // Safe raw queue dispatch via execFile (never shell) using a unique temp file
      const tmpPath = join(tmpdir(), `qcw-label-${ticket.job_id}-${Date.now()}.raw`);
      try {
        writeFileSync(tmpPath, rawCommandPayload, "utf8");
        await new Promise((resolve, reject) => {
          execFile("lp", ["-d", printerName, "-o", "raw", tmpPath], { timeout: 10000 }, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      } catch (err) {
        sendJson(res, 502, {
          ok: false,
          error: { code: "LOCAL_SPOOL_FAILED", message: err instanceof Error ? err.message : "Local CUPS spool failed." },
        });
        return;
      } finally {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }

    const receipt = {
      job_id: ticket.job_id,
      job_no: ticket.job_no,
      device_id: ticket.device_id,
      printer_name: printerName,
      protocol: ticket.protocol,
      copies: Number(ticket.copies),
      payload_sha256: actualSha256,
      accepted_at: new Date().toISOString(),
    };
    printReceipts.push(receipt);

    sendJson(res, 200, {
      ok: true,
      status: "device_printed",
      receipt,
    });
  });

  return { server, printReceipts };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.QCW_PRINT_BRIDGE_PORT ?? 18765);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error("Invalid QCW_PRINT_BRIDGE_PORT; expected 1024..65535.");
    process.exit(1);
  }
  const { server } = createLocalPrintBridgeServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(JSON.stringify({ ok: true, listening: `http://127.0.0.1:${port}` }));
  });
}
