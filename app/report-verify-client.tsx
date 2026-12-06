"use client";

import { useState } from "react";
import { ErrorBlock, Panel, Tag, stamp, useLoad } from "./ui";

export function ReportVerifyClient({ reportCode }: { reportCode: string }) {
  const [pdfHash, setPdfHash] = useState("");
  const [locale, setLocale] = useState<string>("");
  const [submittedHash, setSubmittedHash] = useState<string | null>(null);
  const query = new URLSearchParams({ channel: "public_qr" });
  if (submittedHash) query.set("pdf_sha256", submittedHash);
  if (locale) query.set("locale", locale);
  const { data, error, reload } = useLoad(`/public/reports/verify/${encodeURIComponent(reportCode)}?${query}`);

  const toneByStatus: Record<string, "green" | "yellow" | "red" | "gray"> = {
    valid_current: "green",
    valid_superseded: "yellow",
    revoked: "red",
    hash_mismatch: "red",
    not_found: "gray",
  };

  async function onFileSelected(file: File | undefined) {
    if (!file) return;
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    setPdfHash(hex);
    setSubmittedHash(hex);
  }

  return (
    <main id="main-content" className="shell public-shell">
      <div className="page-head">
        <p className="eyebrow">QC WAREHOUSE / OFFICIAL REPORT VERIFICATION</p>
        <h1>Verify Report {reportCode}</h1>
        <p className="muted">
          Confirm report authenticity directly on QC Warehouse. Optionally check a downloaded PDF file locally in your browser via SHA-256 (your PDF never leaves your browser).
        </p>
      </div>
      {error && (
        <>
          <ErrorBlock error={error} />
          <button type="button" onClick={reload}>Retry verification</button>
        </>
      )}
      {!data && !error && <p role="status">Verifying report code…</p>}
      {data && !error && (
        <Panel title="Verification Result">
          <div className="row flexwrap" style={{ gap: 12, marginBottom: 12 }}>
            <Tag tone={toneByStatus[data.status] ?? "gray"}>{String(data.status).toUpperCase()}</Tag>
            {data.revision_in_progress && <Tag tone="yellow">REVISION IN PROGRESS</Tag>}
            {data.current_release_code && <span className="code">Release: {data.current_release_code}</span>}
            {data.matched_release_code && data.status === "valid_superseded" && (
              <span className="small muted">
                Superseded by {data.superseded_by_release_code} (matched historical release {data.matched_release_code})
              </span>
            )}
          </div>
          {(data.correction_notice_en || data.external_recall_disclaimer_en) && (
            <div
              className="notice"
              style={{
                marginBottom: 12,
                borderColor: data.status === "revoked" ? "#d92d20" : undefined,
              }}
            >
              {data.correction_notice_en && (
                <p style={{ margin: "0 0 6px 0" }}>
                  <strong>{data.status === "revoked" ? "Revoked Report Release:" : "Correction Status:"}</strong>{" "}
                  {data.correction_notice_en}
                </p>
              )}
              {data.correction_notice_zh && (
                <p className="muted small" style={{ margin: "0 0 6px 0" }}>
                  {data.correction_notice_zh}
                </p>
              )}
              {data.external_recall_disclaimer_en && (
                <p className="muted small" style={{ margin: "0 0 4px 0" }}>
                  {data.external_recall_disclaimer_en}
                </p>
              )}
              {data.external_recall_disclaimer_zh && (
                <p className="muted small" style={{ margin: 0 }}>
                  {data.external_recall_disclaimer_zh}
                </p>
              )}
            </div>
          )}
          {data.status !== "not_found" ? (
            <dl className="grid cols3">
              <div><dt>Report Code</dt><dd className="code">{data.report_code}</dd></div>
              <div><dt>Order No.</dt><dd className="code">{data.order_public_no}</dd></div>
              <div><dt>Current Fact Version</dt><dd>v{data.current_fact_version}</dd></div>
              <div><dt>Published At</dt><dd>{stamp(data.current_published_at)}</dd></div>
              <div><dt>Delivered Locales</dt><dd>{(data.delivered_locales ?? []).join(", ")}</dd></div>
              <div><dt>Published Releases</dt><dd>{String(data.published_history_count ?? 1)}</dd></div>
            </dl>
          ) : (
            <p>{data.message_en}</p>
          )}
        </Panel>
      )}
      <Panel title="Optional PDF SHA-256 File Integrity Check">
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            const clean = pdfHash.trim().toLowerCase();
            if (/^[a-f0-9]{64}$/.test(clean)) setSubmittedHash(clean);
            else if (!clean) setSubmittedHash(null);
          }}
        >
          <label>
            Select PDF to hash locally in browser
            <input type="file" accept="application/pdf" onChange={(e) => void onFileSelected(e.target.files?.[0])} />
          </label>
          <label>
            Or paste 64-character SHA-256 hex digest
            <input
              value={pdfHash}
              onChange={(e) => setPdfHash(e.target.value)}
              placeholder="e.g. a1b2c3..."
              maxLength={64}
            />
          </label>
          <label>
            Locale filter (optional)
            <select value={locale} onChange={(e) => setLocale(e.target.value)}>
              <option value="">Any delivered locale</option>
              <option value="en-US">en-US</option>
              <option value="zh-CN">zh-CN</option>
            </select>
          </label>
          <div className="actions">
            <button type="submit" className="primary">Verify SHA-256</button>
            {submittedHash && (
              <button
                type="button"
                onClick={() => {
                  setPdfHash("");
                  setSubmittedHash(null);
                }}
              >
                Clear hash
              </button>
            )}
          </div>
        </form>
      </Panel>
    </main>
  );
}
