#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const VIEWPORTS = [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
];

const PUBLIC_ROUTES = [
  "/",
  "/zh",
  "/catalog",
  "/services/inspection",
  "/services/compare",
  "/services/reference",
  "/categories",
  "/how-it-works",
  "/report-guide",
  "/pricing",
  "/estimate",
  "/sample-report",
  "/storage",
  "/shipping-calculator",
  "/faq",
  "/contact",
];

const CJK_RE = /[\u4e00-\u9fff]/;
const STUB_RE = /\b(TODO|TBD|FIXME|Lorem ipsum)\b|\?\?\?/;

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "google-chrome",
    "chromium",
    "chromium-browser",
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin.startsWith("/")) {
      const check = spawnSync("test", ["-x", bin]);
      if (check.status === 0) return bin;
    } else {
      const check = spawnSync("which", [bin], { encoding: "utf8" });
      if (check.status === 0 && check.stdout.trim()) return check.stdout.trim();
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForHttpReady(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status >= 200 && res.status < 500) return;
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Next.js server at ${url}`);
}

async function waitForDevToolsPort(userDataDir, timeoutMs = 15000) {
  const portFile = join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(portFile, "utf8").trim();
      const [portStr] = content.split(/\r?\n/);
      const port = Number(portStr);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Not written yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Chrome DevToolsActivePort");
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
    this.openPromise = new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener("open", () => resolveOpen());
      this.ws.addEventListener("error", (err) => rejectOpen(err));
    });
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const listeners = this.events.get(msg.method);
        if (listeners) {
          for (const fn of listeners) fn(msg.params);
        }
      }
    });
  }

  async connect() {
    await this.openPromise;
  }

  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, new Set());
    this.events.get(method).add(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore
    }
  }
}

function stripAllowedCjkForEnglishRoute(text) {
  return text
    .replace(/简体中文|中文/g, " ")
    .trim();
}

async function main() {
  const baseUrlArg = process.argv.find((a) => a.startsWith("--base-url="));
  let baseUrl = baseUrlArg ? baseUrlArg.slice("--base-url=".length).replace(/\/$/, "") : null;

  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    console.error("Chrome/Chromium binary not found. Set CHROME_BIN to run check-ui-browser.mjs.");
    process.exit(1);
  }

  const userDataDir = mkdtempSync(join(tmpdir(), "qcw-chrome-ui-"));
  let nextProc = null;
  let chromeProc = null;
  let cdp = null;

  try {
    if (!baseUrl) {
      const nextPort = await getFreePort();
      baseUrl = `http://127.0.0.1:${nextPort}`;
      const nextBin = resolve("node_modules/.bin/next");
      nextProc = spawn(nextBin, ["start", "-H", "127.0.0.1", "-p", String(nextPort)], {
        env: {
          ...process.env,
          QCW_DEMO: "0",
          DATABASE_URL: process.env.DATABASE_URL || "postgresql://placeholder:placeholder@127.0.0.1:5432/qcw_ui_check",
          APP_URL: baseUrl,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitForHttpReady(`${baseUrl}/`);
    }

    chromeProc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );

    const cdpPort = await waitForDevToolsPort(userDataDir);
    const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await listRes.json();
    const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not acquire CDP page target WebSocket URL");
    }

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setExtraHTTPHeaders", {
      headers: { "Accept-Language": "en-US,en;q=0.9" },
    });
    await cdp.send("Runtime.enable");

    const jsExceptions = [];
    cdp.on("Runtime.exceptionThrown", (params) => {
      const details = params?.exceptionDetails;
      jsExceptions.push(details?.exception?.description || details?.text || "Unknown JS exception");
    });

    const failures = [];
    let checkedCount = 0;

    for (const route of PUBLIC_ROUTES) {
      const resp = await fetch(`${baseUrl}${route}`, {
        headers: { "Accept-Language": "en-US,en;q=0.9" },
      });
      if (resp.status !== 200) {
        failures.push({ route, viewport: "fetch", issue: `HTTP ${resp.status}` });
        continue;
      }

      for (const vp of VIEWPORTS) {
        jsExceptions.length = 0;
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: vp.width < 768,
        });
        await cdp.send("Page.navigate", { url: `${baseUrl}${route}` });

        const evalRes = await cdp.send("Runtime.evaluate", {
          awaitPromise: true,
          returnByValue: true,
          expression: `
            new Promise((resolve) => {
              const run = () => requestAnimationFrame(() => requestAnimationFrame(() => {
                const vw = window.innerWidth;
                const sw = document.documentElement.scrollWidth;
                const overflowEls = [];
                if (sw > vw + 1) {
                  for (const el of document.querySelectorAll("*")) {
                    const rect = el.getBoundingClientRect();
                    if (rect.width > 0 && rect.right > vw + 1) {
                      overflowEls.push({
                        tag: el.tagName.toLowerCase(),
                        cls: String(el.className || "").slice(0, 60),
                        right: Math.round(rect.right),
                        vw,
                      });
                      if (overflowEls.length >= 5) break;
                    }
                  }
                }
                const unstyledInputs = [];
                for (const inp of document.querySelectorAll("input, select, textarea")) {
                  const cs = getComputedStyle(inp);
                  const type = inp.getAttribute("type") || "";
                  if (cs.display === "none" || cs.visibility === "hidden" || type === "hidden" || type === "checkbox" || type === "radio") continue;
                  const br = parseFloat(cs.borderRadius || "0");
                  const padL = parseFloat(cs.paddingLeft || "0");
                  if (br <= 0 && padL <= 0) {
                    unstyledInputs.push({ tag: inp.tagName.toLowerCase(), name: inp.getAttribute("name") || "" });
                  }
                }
                const topbarControls = [];
                if (vw >= 1024) {
                  for (const el of document.querySelectorAll(".public-header-actions a.button, .public-header-actions button.button, .public-header-actions .locale-select select, .public-header-actions .public-signout-btn button")) {
                    const rect = el.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) {
                      topbarControls.push({ tag: el.tagName.toLowerCase(), cls: String(el.className || "").slice(0, 40), height: Math.round(rect.height * 10) / 10 });
                    }
                  }
                }
                resolve({
                  vw,
                  sw,
                  overflowEls,
                  unstyledInputs,
                  topbarControls,
                  text: (document.body?.innerText || "").trim(),
                });
              }));
              if (document.readyState === "complete") setTimeout(run, 60);
              else window.addEventListener("load", () => setTimeout(run, 60), { once: true });
            })
          `,
        });

        const metrics = evalRes?.result?.value;
        checkedCount += 1;
        if (!metrics) {
          failures.push({ route, viewport: `${vp.width}x${vp.height}`, issue: "Failed to evaluate page metrics" });
          continue;
        }
        if (jsExceptions.length > 0) {
          failures.push({ route, viewport: `${vp.width}x${vp.height}`, issue: `JS error: ${jsExceptions[0].slice(0, 120)}` });
        }
        if (metrics.sw > metrics.vw + 1) {
          failures.push({
            route,
            viewport: `${vp.width}x${vp.height}`,
            issue: `Horizontal overflow ${metrics.sw}px > ${metrics.vw}px (${JSON.stringify(metrics.overflowEls)})`,
          });
        }
        if (metrics.unstyledInputs.length > 0) {
          failures.push({
            route,
            viewport: `${vp.width}x${vp.height}`,
            issue: `Unstyled form inputs: ${JSON.stringify(metrics.unstyledInputs)}`,
          });
        }
        if (vp.width >= 1024 && Array.isArray(metrics.topbarControls) && metrics.topbarControls.length > 1) {
          const heights = metrics.topbarControls.map((c) => c.height);
          const spread = Math.max(...heights) - Math.min(...heights);
          if (spread > 2) {
            failures.push({
              route,
              viewport: `${vp.width}x${vp.height}`,
              issue: `Topbar control height mismatch (${spread}px spread): ${JSON.stringify(metrics.topbarControls)}`,
            });
          }
        }
        if (STUB_RE.test(metrics.text)) {
          const m = metrics.text.match(STUB_RE);
          failures.push({ route, viewport: `${vp.width}x${vp.height}`, issue: `Stub token found: ${m?.[0]}` });
        }
        if (route === "/zh" || route.startsWith("/zh/")) {
          if (!CJK_RE.test(metrics.text)) {
            failures.push({ route, viewport: `${vp.width}x${vp.height}`, issue: "Expected Chinese copy on /zh route" });
          }
        } else {
          const scrubbed = stripAllowedCjkForEnglishRoute(metrics.text);
          if (CJK_RE.test(scrubbed)) {
            const idx = scrubbed.search(CJK_RE);
            const snippet = scrubbed.slice(Math.max(0, idx - 25), idx + 45).replace(/\s+/g, " ");
            failures.push({
              route,
              viewport: `${vp.width}x${vp.height}`,
              issue: `Unexpected CJK on English route: "...${snippet}..."`,
            });
          }
        }
      }
    }

    if (failures.length > 0) {
      console.error(`Browser UI check FAILED (${failures.length} issues across ${checkedCount} route×viewport checks):`);
      console.error(JSON.stringify(failures, null, 2));
      process.exit(1);
    }

    console.log(
      `Browser UI check OK: ${checkedCount}/${PUBLIC_ROUTES.length * VIEWPORTS.length} route×viewport pairs (${PUBLIC_ROUTES.length} routes × ${VIEWPORTS.length} viewports) passed with 0 horizontal overflow, 0 unstyled inputs, 0 JS errors, and clean EN/ZH rendering.`,
    );
  } finally {
    if (cdp) cdp.close();
    if (chromeProc && !chromeProc.killed) chromeProc.kill("SIGKILL");
    if (nextProc && !nextProc.killed) nextProc.kill("SIGTERM");
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

main().catch((err) => {
  console.error("Browser UI check crashed:", err);
  process.exit(1);
});
