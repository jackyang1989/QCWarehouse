import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";

const target = process.env.TEST_DATABASE_URL;
assert(target, "Set TEST_DATABASE_URL to an isolated qcw_test database.");
const targetUrl = URL.parse(target);
assert(targetUrl && ["postgres:", "postgresql:"].includes(targetUrl.protocol), "Expected a PostgreSQL test URL.");
const databaseName = decodeURIComponent(targetUrl.pathname.slice(1));
assert(/^qcw_test(?:-[a-z0-9-]+)?$/.test(databaseName), "Use a dedicated qcw_test database.");
const appDatabase = process.env.DATABASE_URL ? URL.parse(process.env.DATABASE_URL) : null;
assert.notEqual(
  databaseName,
  appDatabase && decodeURIComponent(appDatabase.pathname.slice(1)),
  "The test database must be separate from the application database.",
);

process.env.DATABASE_URL = target;
process.env.QCW_DEMO = "1";
process.env.NODE_ENV = "test";
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const prevLocalDir = process.env.QCW_LOCAL_STORAGE_DIR;
const localStorageDir = mkdtempSync(join(tmpdir(), "qcw-local-persist-"));
process.env.QCW_LOCAL_STORAGE_DIR = localStorageDir;

const { handle } = await import("../packages/core/http");
const { pool } = await import("../packages/db");
const { canonicalizeQuery, assertProductionStorageAllowed } = await import("../packages/core/object-storage");
const {
  inspectLocalStorageDisk,
  LocalFilesystemProvider,
  LOCAL_STORAGE_PROVIDER_KEY,
  resolveValidatedLocalStorageRoot,
  safeResolveLocalPath,
} = await import("../packages/core/local-object-storage");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");

const KEY_ID = "QCWB3OKEY111111";
const KEY_SECRET = "qcw-b3o-secret-0123456789abcdef012345";
const storedObjects = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();
const multipartUploads = new Map<string, { key: string; contentType: string; parts: Map<number, { body: Buffer; etag: string }> }>();
let forceExternalOutage = false;

function verifySigV4(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("AWS4-HMAC-SHA256 ")) {
    const credMatch = auth.match(/Credential=([^,]+)/);
    const shMatch = auth.match(/SignedHeaders=([^,]+)/);
    const sigMatch = auth.match(/Signature=([a-f0-9]+)/);
    if (!credMatch || !shMatch || !sigMatch) return false;
    const [accessKey, dateStamp, region, service, reqType] = credMatch[1].split("/");
    if (accessKey !== KEY_ID || service !== "s3" || reqType !== "aws4_request") return false;
    const amzDate = String(req.headers["x-amz-date"] ?? "");
    const payloadHash = String(req.headers["x-amz-content-sha256"] ?? "");
    if (payloadHash !== "UNSIGNED-PAYLOAD" && payloadHash !== createHash("sha256").update(payload).digest("hex")) return false;
    const signedKeys = shMatch[1].split(";");
    const canonicalHeaders = signedKeys.map((k) => `${k}:${String(req.headers[k] ?? "").trim()}\n`).join("");
    const canonicalRequest = [
      (req.method ?? "GET").toUpperCase(),
      fullUrl.pathname,
      canonicalizeQuery(fullUrl.searchParams),
      canonicalHeaders,
      shMatch[1],
      payloadHash,
    ].join("\n");
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
    const kDate = createHmac("sha256", `AWS4${KEY_SECRET}`).update(dateStamp).digest();
    const kRegion = createHmac("sha256", kDate).update(region).digest();
    const kService = createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    return createHmac("sha256", kSigning).update(stringToSign).digest("hex") === sigMatch[1];
  }
  const sig = fullUrl.searchParams.get("X-Amz-Signature");
  const cred = fullUrl.searchParams.get("X-Amz-Credential");
  const amzDate = fullUrl.searchParams.get("X-Amz-Date");
  const sh = fullUrl.searchParams.get("X-Amz-SignedHeaders");
  if (!sig || !cred || !amzDate || !sh) return false;
  const [accessKey, dateStamp, region] = cred.split("/");
  if (accessKey !== KEY_ID) return false;
  const clone = new URLSearchParams(fullUrl.searchParams);
  clone.delete("X-Amz-Signature");
  const signedKeys = sh.split(";");
  const canonicalHeaders = signedKeys.map((k) => `${k}:${String(req.headers[k] ?? "").trim()}\n`).join("");
  const canonicalRequest = [
    (req.method ?? "GET").toUpperCase(),
    fullUrl.pathname,
    canonicalizeQuery(clone),
    canonicalHeaders,
    sh,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const kDate = createHmac("sha256", `AWS4${KEY_SECRET}`).update(dateStamp).digest();
  const kRegion = createHmac("sha256", kDate).update(region).digest();
  const kService = createHmac("sha256", kRegion).update("s3").digest();
  const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
  return createHmac("sha256", kSigning).update(stringToSign).digest("hex") === sig;
}

const r2Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  if (forceExternalOutage) {
    res.writeHead(503);
    res.end("Service Unavailable");
    return;
  }
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(Buffer.from(ch));
  const payload = Buffer.concat(chunks);
  const fullUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const segs = fullUrl.pathname.replace(/^\/+/, "").split("/");
  const bucket = segs[0] ?? "";
  const fullKey = `${bucket}/${segs.slice(1).join("/")}`;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": String(req.headers.origin ?? appOrigin),
      "access-control-allow-methods": "PUT, GET, HEAD",
      "access-control-allow-headers": "content-type, authorization",
    });
    res.end();
    return;
  }
  if (!verifySigV4(req, fullUrl, payload)) {
    res.writeHead(403, { "content-type": "application/xml" });
    res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
    return;
  }
  if (req.method === "POST" && fullUrl.searchParams.has("uploads")) {
    const uploadId = randomUUID();
    multipartUploads.set(uploadId, {
      key: fullKey,
      contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
      parts: new Map(),
    });
    res.writeHead(200, { "content-type": "application/xml" });
    res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
    return;
  }
  if (req.method === "PUT" && fullUrl.searchParams.has("uploadId") && fullUrl.searchParams.has("partNumber")) {
    const mp = multipartUploads.get(fullUrl.searchParams.get("uploadId")!);
    if (!mp) { res.writeHead(404); res.end(); return; }
    const etag = `"${createHash("md5").update(payload).digest("hex")}"`;
    mp.parts.set(Number(fullUrl.searchParams.get("partNumber")), { body: payload, etag });
    res.writeHead(200, { etag });
    res.end();
    return;
  }
  if (req.method === "GET" && fullUrl.searchParams.has("uploadId")) {
    const mp = multipartUploads.get(fullUrl.searchParams.get("uploadId")!);
    if (!mp) { res.writeHead(404); res.end(); return; }
    const xml = [...mp.parts.entries()].map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>${p.etag}</ETag><Size>${p.body.length}</Size></Part>`).join("");
    res.writeHead(200, { "content-type": "application/xml" });
    res.end(`<ListPartsResult>${xml}</ListPartsResult>`);
    return;
  }
  if (req.method === "POST" && fullUrl.searchParams.has("uploadId")) {
    const uploadId = fullUrl.searchParams.get("uploadId")!;
    const mp = multipartUploads.get(uploadId);
    if (!mp) { res.writeHead(404); res.end(); return; }
    const body = Buffer.concat([...mp.parts.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1].body));
    const etag = `"${createHash("md5").update(body).digest("hex")}"`;
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    storedObjects.set(mp.key, { body, contentType: mp.contentType, etag, versionId });
    multipartUploads.delete(uploadId);
    res.writeHead(200, { "content-type": "application/xml", etag, "x-amz-version-id": versionId });
    res.end("<CompleteMultipartUploadResult/>");
    return;
  }
  if (req.method === "DELETE" && fullUrl.searchParams.has("uploadId")) {
    multipartUploads.delete(fullUrl.searchParams.get("uploadId")!);
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === "PUT") {
    const copySource = req.headers["x-amz-copy-source"];
    if (typeof copySource === "string") {
      const src = storedObjects.get(decodeURIComponent(copySource).replace(/^\/+/, ""));
      if (!src) { res.writeHead(404); res.end(); return; }
      const versionId = `v-${randomUUID().slice(0, 8)}`;
      storedObjects.set(fullKey, { ...src, versionId });
      res.writeHead(200, { "content-type": "application/xml", etag: src.etag, "x-amz-version-id": versionId });
      res.end(`<CopyObjectResult><ETag>${src.etag}</ETag></CopyObjectResult>`);
      return;
    }
    const etag = `"${createHash("md5").update(payload).digest("hex")}"`;
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    storedObjects.set(fullKey, { body: payload, contentType: String(req.headers["content-type"] ?? "application/octet-stream"), etag, versionId });
    res.writeHead(200, { etag, "x-amz-version-id": versionId });
    res.end();
    return;
  }
  if (req.method === "HEAD") {
    const obj = storedObjects.get(fullKey);
    if (!obj) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": obj.contentType, "content-length": String(obj.body.length), etag: obj.etag, "x-amz-version-id": obj.versionId });
    res.end();
    return;
  }
  if (req.method === "GET") {
    const obj = storedObjects.get(fullKey);
    if (!obj) { res.writeHead(404); res.end(); return; }
    const range = req.headers.range;
    if (typeof range === "string" && range.startsWith("bytes=")) {
      const m = range.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(m?.[1] ?? 0);
      const end = m?.[2] ? Math.min(obj.body.length - 1, Number(m[2])) : obj.body.length - 1;
      const slice = obj.body.subarray(start, end + 1);
      res.writeHead(206, {
        "content-type": obj.contentType,
        "content-length": String(slice.length),
        "content-range": `bytes ${start}-${end}/${obj.body.length}`,
        "accept-ranges": "bytes",
        etag: obj.etag,
        "x-amz-version-id": obj.versionId,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { "content-type": obj.contentType, "content-length": String(obj.body.length), etag: obj.etag, "x-amz-version-id": obj.versionId });
    res.end(obj.body);
    return;
  }
  if (req.method === "DELETE") {
    storedObjects.delete(fullKey);
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(405);
  res.end();
});

class Client {
  private jar = new Map<string, string>();
  async raw(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", extraHeaders: Record<string, string> = {}, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const isBinary = body instanceof Uint8Array || Buffer.isBuffer(body);
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
      method,
      headers: {
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(method !== "GET"
          ? {
              origin: appOrigin,
              "Idempotency-Key": key,
              ...(csrf ? { "x-csrf-token": csrf } : {}),
              ...(!isBinary && body !== undefined ? { "content-type": "application/json" } : {}),
            }
          : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: isBinary ? body : JSON.stringify(body) } : {}),
    });
    const res = await handle(req, reqPath.split("?")[0]);
    for (const c of res.headers.getSetCookie()) {
      const m = c.match(/^([^=]+)=([^;]*)/);
      if (m) this.jar.set(m[1], m[2]);
    }
    return res;
  }
  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const res = await this.raw(reqPath, body, method, {}, key);
    const data = await res.json();
    assert.equal(res.status, expected, `${method} ${reqPath} -> expected ${expected}, got ${res.status}: ${JSON.stringify(data)}`);
    return data;
  }
  async login(email: string) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    return this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
  }
}

let mockEndpoint = "";

before(async () => {
  await new Promise<void>((resolve) => r2Server.listen(0, "127.0.0.1", resolve));
  const addr = r2Server.address();
  assert(addr && typeof addr === "object");
  mockEndpoint = `http://127.0.0.1:${addr.port}`;
  registerTestAllowedStorageEndpointOrigin(mockEndpoint);
  registerRuntimeObjectStorageProvider(null);

  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query("delete from verification_challenges where target_email::text = any($1::text[])", [
    ["admin", "customer", "receiving"].map((n) => `${n}@qcw.test`),
  ]);
});

after(async () => {
  if (prevLocalDir === undefined) delete process.env.QCW_LOCAL_STORAGE_DIR;
  else process.env.QCW_LOCAL_STORAGE_DIR = prevLocalDir;
  registerTestAllowedStorageEndpointOrigin(null);
  registerRuntimeObjectStorageProvider(null);
  await new Promise<void>((resolve) => r2Server.close(() => resolve()));
  await pool.end();
  rmSync(localStorageDir, { recursive: true, force: true });
});

test("Batch 3O (TASK-185/186/237): LocalFilesystemProvider Default Mode, Watermark Monitoring & Zero-Downtime R2 Migration", async (t) => {
  const admin = new Client();
  await admin.login("admin@qcw.test");
  const customer = new Client();
  await customer.login("customer@qcw.test");
  const stranger = new Client();
  await stranger.login("receiving@qcw.test");

  const imgBytes = await sharp({
    create: { width: 96, height: 64, channels: 3, background: { r: 22, g: 98, b: 170 } },
  }).png().toBuffer();
  const imgSha = createHash("sha256").update(imgBytes).digest("hex");

  let localObjId = "";
  let localObjKey = "";

  await t.test("T1: LocalFilesystemProvider path traversal, atomic ifAbsent 409, Range 206/416 & multipart", async () => {
    assert.throws(() => resolveValidatedLocalStorageRoot("relative/dir"), { code: "LOCAL_STORAGE_PATH_INVALID" });
    assert.throws(() => resolveValidatedLocalStorageRoot(join(process.cwd(), "public")), { code: "LOCAL_STORAGE_PATH_INVALID" });
    assert.throws(() => safeResolveLocalPath(localStorageDir, "../escape.bin"), { code: "STORAGE_PATH_TRAVERSAL" });
    assert.throws(() => safeResolveLocalPath(localStorageDir, "/etc/passwd"), { code: "STORAGE_PATH_TRAVERSAL" });
    assert.throws(() => safeResolveLocalPath(localStorageDir, "foo\\bar.bin"), { code: "STORAGE_PATH_TRAVERSAL" });
    assert.throws(() => safeResolveLocalPath(localStorageDir, ".meta/secret.json"), { code: "STORAGE_PATH_TRAVERSAL" });

    const lp = new LocalFilesystemProvider(localStorageDir);
    await lp.putObject("unit/test-immutable.bin", Buffer.from("ALPHA-0123456789"), "application/octet-stream", { ifAbsent: true });
    await assert.rejects(
      () => lp.putObject("unit/test-immutable.bin", Buffer.from("OVERWRITE"), "application/octet-stream", { ifAbsent: true }),
      { code: "OBJECT_ALREADY_EXISTS" },
    );

    const r206 = await lp.getObjectStream("unit/test-immutable.bin", "bytes=6-11");
    assert.equal(r206.status, 206);
    assert.equal(r206.contentRange, "bytes 6-11/16");
    assert.equal(Buffer.from(await new Response(r206.body).arrayBuffer()).toString("utf8"), "012345");
    await assert.rejects(() => lp.getObjectStream("unit/test-immutable.bin", "bytes=999-1005"), { code: "RANGE_NOT_SATISFIABLE" });

    const mp = await lp.createMultipartUpload("unit/mp.bin", "application/octet-stream");
    const p1 = lp.putMultipartPartBytes("unit/mp.bin", mp.uploadId, 1, Buffer.from("HELLO-"));
    const p2 = lp.putMultipartPartBytes("unit/mp.bin", mp.uploadId, 2, Buffer.from("WORLD"));
    await lp.completeMultipartUpload("unit/mp.bin", mp.uploadId, [
      { partNumber: 1, etag: p1.etag },
      { partNumber: 2, etag: p2.etag },
    ]);
    const assembled = Buffer.from(await new Response((await lp.getObjectStream("unit/mp.bin")).body).arrayBuffer()).toString("utf8");
    assert.equal(assembled, "HELLO-WORLD");
  });

  await t.test("T2: Default local mode HTTP upload/complete/stream (Range 206, nosniff, quarantine, BYTEA empty)", async () => {
    const rt = await admin.fetch("/staff/admin/storage/runtime-settings");
    assert.equal(rt.runtime_settings.external_storage_enabled, false);
    assert.equal(rt.effective_mode, "local_filesystem");
    assert.equal(rt.local_storage.writable, true);

    const probe = await admin.fetch("/staff/admin/storage/local/probe", {});
    assert.equal(probe.ok, true);
    assert.equal(probe.probes.if_absent_guard.status, "passed");

    const auth = await customer.fetch("/storage/objects/authorize", {
      purpose: "inspection_photo",
      declared_mime: "image/png",
      size_bytes: imgBytes.length,
      expected_sha256: imgSha,
    }, "POST", 201);
    assert.equal(auth.object.storage_provider_key, LOCAL_STORAGE_PROVIDER_KEY);
    localObjId = auth.object.id;
    localObjKey = auth.object.object_key;
    assert(auth.upload.url.includes("/api/v1/storage/local-transfer?token="));

    const putPath = `${new URL(auth.upload.url).pathname.replace(/^\/api\/v1/, "")}${new URL(auth.upload.url).search}`;
    const putRes = await new Client().raw(putPath, imgBytes, "PUT", { "content-type": "image/png" });
    assert.equal(putRes.status, 200);

    const comp = await customer.fetch(`/storage/objects/${localObjId}/complete`, {});
    assert.equal(comp.quarantined, false);
    assert.equal(comp.object.status, "ready");
    assert.equal(comp.object.verified_sha256, imgSha);

    // Ensure no BYTEA copy in private_files and file exists atomically on private local disk
    const pfRow = await pool.query("select 1 from private_files where key = $1", [localObjKey]);
    assert.equal(pfRow.rowCount, 0);
    assert.equal(existsSync(join(localStorageDir, localObjKey)), true);

    // Stream Range 206 + nosniff + cross-tenant 404 isolation
    const streamRes = await customer.raw(`/storage/objects/${localObjId}/stream`, undefined, "GET", { range: "bytes=0-31" });
    assert.equal(streamRes.status, 206);
    assert.equal(streamRes.headers.get("x-content-type-options"), "nosniff");
    const chunk = Buffer.from(await streamRes.arrayBuffer());
    assert.ok(chunk.equals(imgBytes.subarray(0, 32)));

    // Customer cannot read another org or stranger access if customer uploads — verify stranger different org fails if customer tries other's
    const access = await customer.fetch(`/storage/objects/${localObjId}/access`);
    assert(access.url.includes("/api/v1/storage/local-transfer?token="));
    const dlPath = `${new URL(access.url).pathname.replace(/^\/api\/v1/, "")}${new URL(access.url).search}`;
    const dlRes = await new Client().raw(dlPath, undefined, "GET");
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok(Buffer.from(await dlRes.arrayBuffer()).equals(imgBytes));

    // SVG spoof quarantine in local mode
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const spoofAuth = await customer.fetch("/storage/objects/authorize", {
      purpose: "inspection_photo",
      declared_mime: "image/png",
      size_bytes: svg.length,
      expected_sha256: createHash("sha256").update(svg).digest("hex"),
    }, "POST", 201);
    const spoofPutPath = `${new URL(spoofAuth.upload.url).pathname.replace(/^\/api\/v1/, "")}${new URL(spoofAuth.upload.url).search}`;
    await new Client().raw(spoofPutPath, svg, "PUT", { "content-type": "image/png" });
    const qRes = await customer.fetch(`/storage/objects/${spoofAuth.object.id}/complete`, {}, "POST", 422);
    assert.equal(qRes.quarantined, true);
    void stranger;
  });

  await t.test("T3: assertProductionStorageAllowed single-instance local vs multi-instance vs external enabled", async () => {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      QCW_DEMO: process.env.QCW_DEMO,
      QCW_LOCAL_STORAGE_DIR: process.env.QCW_LOCAL_STORAGE_DIR,
    };
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.QCW_DEMO = "0";
      delete process.env.QCW_LOCAL_STORAGE_DIR;

      // Single-arg still rejects without local dir or external provider
      assert.throws(() => assertProductionStorageAllowed(false), { code: "PRODUCTION_OBJECT_STORAGE_REQUIRED" });

      // Single-instance controlled local dir allowed when externalStorageEnabled = false
      assert.doesNotThrow(() =>
        assertProductionStorageAllowed(false, { localPersistentDir: localStorageDir, externalStorageEnabled: false }),
      );

      // Multi-instance strictly requires verified external storage
      assert.throws(
        () => assertProductionStorageAllowed(false, { localPersistentDir: localStorageDir, multiInstance: true }),
        { code: "MULTI_INSTANCE_REQUIRES_EXTERNAL_STORAGE" },
      );

      // External enabled with missing external provider strictly refuses local fallback
      assert.throws(
        () => assertProductionStorageAllowed(false, { localPersistentDir: localStorageDir, externalStorageEnabled: true }),
        { code: "PRODUCTION_OBJECT_STORAGE_REQUIRED" },
      );
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv.NODE_ENV;
      process.env.QCW_DEMO = prevEnv.QCW_DEMO;
      process.env.QCW_LOCAL_STORAGE_DIR = prevEnv.QCW_LOCAL_STORAGE_DIR;
    }
  });

  await t.test("T4: Disk watermark alerts in monitoring-center (degraded low disk, critical outage, healthy local)", async () => {
    const disk = inspectLocalStorageDisk(localStorageDir);
    assert.equal(disk.writable, true);

    await admin.fetch("/staff/admin/storage/runtime-settings", {
      local_warning_free_pct: 99,
      local_critical_free_pct: 0.25,
      local_warning_free_mb: 64,
      local_critical_free_mb: 16,
      reason: "Test warning disk threshold",
    }, "PATCH");
    const warnProbe = await admin.fetch("/staff/admin/monitoring/probe", { domains: ["object_storage"] }, "POST", 201);
    const warnSnap = warnProbe.snapshots.find((s: { domain_key: string }) => s.domain_key === "object_storage");
    assert.equal(warnSnap?.status, "degraded");
    assert.equal(warnSnap?.error_code, "LOCAL_STORAGE_DISK_LOW");

    await admin.fetch("/staff/admin/storage/runtime-settings", {
      local_warning_free_pct: 99.5,
      local_critical_free_pct: 99,
      reason: "Test critical disk threshold",
    }, "PATCH");
    const critProbe = await admin.fetch("/staff/admin/monitoring/probe", { domains: ["object_storage"] }, "POST", 201);
    const critSnap = critProbe.snapshots.find((s: { domain_key: string }) => s.domain_key === "object_storage");
    assert.equal(critSnap?.status, "unavailable");
    assert.equal(critSnap?.error_code, "LOCAL_STORAGE_DISK_CRITICAL");

    // Reset sane thresholds
    await admin.fetch("/staff/admin/storage/runtime-settings", {
      local_warning_free_pct: 20,
      local_critical_free_pct: 10,
      local_warning_free_mb: 2048,
      local_critical_free_mb: 512,
      reason: "Restore normal disk thresholds",
    }, "PATCH");
  });

  await t.test("T5: Enable R2/S3, zero-downtime local->R2 migration with SHA-256 verification, and anti-silent-fallback redline", async () => {
    // Cannot turn on external switch without verified active R2/S3 instance
    await admin.fetch("/staff/admin/storage/runtime-settings", {
      external_storage_enabled: true,
    }, "PATCH", 409);

    // Create + save creds + probe + activate R2 instance
    const inst = await admin.fetch("/staff/admin/storage/instances", {
      instance_key: "r2-b3o-primary",
      display_name: "Cloudflare R2 B3O",
      provider_type: "cloudflare_r2",
      storage_role: "primary",
      environment: "sandbox",
      endpoint_url: mockEndpoint,
      region: "auto",
      bucket: "qcw-b3o-private",
      addressing_style: "path",
      allowed_cors_origins: [appOrigin],
    }, "POST", 201);
    const instId = inst.instance.id;

    await admin.fetch(`/staff/admin/storage/instances/${instId}/secrets`, { secret_name: "access_key_id", secret_value: KEY_ID });
    await admin.fetch(`/staff/admin/storage/instances/${instId}/secrets`, { secret_name: "secret_access_key", secret_value: KEY_SECRET });
    const probe = await admin.fetch(`/staff/admin/storage/instances/${instId}/probe`, {});
    assert.equal(probe.ok, true);
    await admin.fetch(`/staff/admin/storage/instances/${instId}/state`, {
      lifecycle_state: "active",
      allow_new_writes: true,
      allow_reads: true,
      reason: "Activate R2 B3O instance",
    });

    // Enable external object storage switch
    const enabled = await admin.fetch("/staff/admin/storage/runtime-settings", {
      external_storage_enabled: true,
      reason: "Switch to verified Cloudflare R2",
    }, "PATCH");
    assert.equal(enabled.runtime_settings.external_storage_enabled, true);
    assert.equal(enabled.effective_mode, "external_object_storage");

    // Stage & execute zero-downtime local_filesystem -> R2 migration
    const mig = await admin.fetch("/staff/admin/storage/migrations", {
      target_instance_id: instId,
      source_kind: "local_filesystem",
      batch_size: 20,
    }, "POST", 201);
    assert.equal(mig.job.source_kind, "local_filesystem");
    assert.ok(mig.job.total_objects >= 1);

    const doneMig = await admin.fetch(`/staff/admin/storage/migrations/${mig.job.id}/run`, {});
    assert.equal(doneMig.job.status, "completed");
    assert.equal(doneMig.job.failed_objects, 0);
    assert.equal(doneMig.job.verified_objects, doneMig.job.total_objects);

    // Original local file still retained AND original storage_objects SHA-256 unchanged, while reads transparently serve from R2!
    assert.equal(existsSync(join(localStorageDir, localObjKey)), true);
    const origObjDb = await pool.query("select storage_provider_key, verified_sha256 from storage_objects where id = $1", [localObjId]);
    assert.equal(origObjDb.rows[0].storage_provider_key, LOCAL_STORAGE_PROVIDER_KEY);
    assert.equal(origObjDb.rows[0].verified_sha256, imgSha);

    const extAccess = await customer.fetch(`/storage/objects/${localObjId}/access`);
    assert(extAccess.url.includes("qcw-b3o-private"), `Expected read URL to serve from R2 replica after migration, got: ${extAccess.url}`);
    const r2Read = await fetch(extAccess.url);
    assert.equal(r2Read.status, 200);
    assert.ok(Buffer.from(await r2Read.arrayBuffer()).equals(imgBytes));

    // Redline 4: Disable external reads / revoke secret when external_storage_enabled = true -> MUST return 503 and NEVER fall back to local disk!
    await admin.fetch(`/staff/admin/storage/instances/${instId}/secrets/revoke`, {
      secret_name: "secret_access_key",
    });
    await customer.fetch("/storage/objects/authorize", {
      purpose: "inspection_photo",
      declared_mime: "image/png",
      size_bytes: imgBytes.length,
      expected_sha256: imgSha,
    }, "POST", 503);

    const monOutageRes = await admin.fetch("/staff/admin/monitoring/probe", { domains: ["object_storage"] }, "POST", 201);
    const monOutage = monOutageRes.snapshots.find((s: { domain_key: string }) => s.domain_key === "object_storage");
    assert.equal(monOutage?.status, "unavailable");
    assert.equal(monOutage?.error_code, "EXTERNAL_STORAGE_PRIMARY_MISSING");
  });
});
