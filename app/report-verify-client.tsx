"use client";

import { useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { Panel, Tag, stamp, useLoad } from "./ui";

type Check = { hash: string | null; locale: string; request: number };

function VerificationResult({reportCode, check}: {reportCode: string; check: Check}) {
  const zh = useLocale().locale === "zh-CN";
  const query = new URLSearchParams({channel: "public_qr"});
  if (check.hash) query.set("pdf_sha256", check.hash);
  if (check.locale) query.set("locale", check.locale);
  const { data, error, reload } = useLoad(`/public/reports/verify/${encodeURIComponent(reportCode)}?${query}`);
  if (error) return <div className="notice error" role="alert">
    <p>{zh ? "核验未完成，暂时无法确认报告状态。" : "Verification failed. The report status could not be confirmed."}</p>
    <button className="button" type="button" onClick={reload}>{zh ? "重试核验" : "Retry verification"}</button>
  </div>;
  if (!data) return <p role="status">{zh ? "正在核验…" : "Verifying…"}</p>;

  const verdicts: Record<string, [string, string, "green"|"red"|"yellow"|"gray"]> = {
    valid_current: check.hash ? ["与当前发布的 PDF 一致", "Matches a current PDF", "green"]
      : ["编号已登记", "Registered report code", "green"],
    valid_superseded: ["历史版本，已有修订版", "Superseded by a newer release", "yellow"],
    revoked: ["此版本已撤销，请勿使用", "Revoked. Do not use this version.", "red"],
    hash_mismatch: ["摘要与所选范围内的已发布 PDF 不符", "No published PDF matches this digest and language", "red"],
    not_found: ["未找到已发布的报告", "Published report not found", "gray"],
  };
  const verdict = verdicts[data.status] ?? ["状态未核实", "Unverified status", "gray"];
  const notice = zh ? data.correction_notice_zh : data.correction_notice_en;
  const disclaimer = zh ? data.external_recall_disclaimer_zh : data.external_recall_disclaimer_en;
  return <Panel title={check.hash ? (zh ? "PDF 核验结果" : "PDF verification") : (zh ? "报告编号核验" : "Report code verification")}>
    <div className="row flexwrap" role="status" style={{gap:10}}>
      <Tag tone={data.revision_in_progress || data.closed_with_limitations ? (verdict[2] === "green" ? "yellow" : verdict[2]) : verdict[2]}>
        {verdict[zh ? 0 : 1]}
      </Tag>
      {data.revision_in_progress && <Tag tone="yellow">{zh ? "修订核查中" : "Revision in progress"}</Tag>}
      {data.closed_with_limitations && <Tag tone="yellow">{zh ? "受限结案" : "Closed with limitations"}</Tag>}
    </div>
    {!check.hash && <p className="muted">{zh ? "尚未核对文件。编号核验不代表您手中的 PDF 内容一致。" :
      "No file checked. A registered code alone does not verify the contents of your PDF."}</p>}
    {check.hash && <p className="code small" style={{overflowWrap:"anywhere"}}>SHA-256 · {check.hash}</p>}
    {(notice || disclaimer) && <div className="notice">
      {notice && <p>{notice}</p>}{disclaimer && <p className="small">{disclaimer}</p>}
    </div>}
    {data.status !== "not_found" && <dl className="grid cols3" style={{overflowWrap:"anywhere"}}>
      <div><dt>{zh?"当前发布单":"Current release"}</dt><dd>{data.current_release_code}</dd></div>
      <div><dt>{zh?"委托单号":"Order"}</dt><dd>{data.order_public_no}</dd></div>
      <div><dt>{zh?"当前检查版本":"Current inspection version"}</dt><dd>v{data.current_fact_version}</dd></div>
      <div><dt>{zh?"当前发布时间":"Published"}</dt><dd>{stamp(data.current_published_at,zh)}</dd></div>
      <div><dt>{zh?"交付语种":"Delivered languages"}</dt><dd>{(data.delivered_locales ?? []).join(", ")}</dd></div>
      <div><dt>{zh?"累计发布次数":"Releases"}</dt><dd>{data.published_history_count ?? 1}</dd></div>
      {check.hash && data.matched_release_code && <div><dt>{zh?"匹配的发布单":"Matching release"}</dt><dd>{data.matched_release_code}</dd></div>}
      {data.superseded_by_release_code && <div><dt>{zh?"替代发布单":"Replacement release"}</dt><dd>{data.superseded_by_release_code}</dd></div>}
    </dl>}
  </Panel>;
}

export function ReportVerifyClient({ reportCode }: { reportCode: string }) {
  const zh = useLocale().locale === "zh-CN";
  const [pdfHash, setPdfHash] = useState("");
  const [locale, setLocale] = useState("");
  const [check, setCheck] = useState<Check|null>({hash:null, locale:"", request:0});
  const [editing, setEditing] = useState<"typing"|"digest"|"invalid"|"failed">("typing");
  const fileInput = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const invalid = !/^[a-f0-9]{64}$/i.test(pdfHash.trim());

  // A draft digest is never a result. Invalidate a previous match immediately
  // and ignore a late file read after a paste, clear or subsequent selection.
  function edit(value:string) {
    sequence.current++;
    if (fileInput.current) fileInput.current.value = "";
    setCheck(null);
    setEditing("typing");
    setPdfHash(value);
  }
  async function onFileSelected(file: File | undefined) {
    const request = ++sequence.current;
    setPdfHash("");
    setCheck(null);
    setEditing("digest");
    try {
      if (!file || (await file.slice(0,5).text()) !== "%PDF-") throw new Error("invalid PDF");
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      if (request !== sequence.current) return;
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
      setPdfHash(hash);
      setCheck({hash, locale, request});
      setEditing("typing");
    } catch {
      if (request !== sequence.current) return;
      setEditing("failed");
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  return <main id="main-content">
    <div className="page-head">
      <p className="eyebrow">{zh?"官方报告验真":"OFFICIAL REPORT VERIFICATION"}</p>
      <h1 style={{overflowWrap:"anywhere"}}>{reportCode}</h1>
      <p className="muted">{zh ?
        "选择下载的 PDF 或粘贴 SHA-256 摘要。文件在浏览器本地计算摘要，不上传文件。" :
        "Select a downloaded PDF or paste its SHA-256 digest. Your browser computes the digest locally. The file is never uploaded."}</p>
    </div>
    {check && <VerificationResult key={check.request} check={check} reportCode={reportCode}/>}
    <Panel title={zh?"核对 PDF 文件":"Check a PDF"}>
      <form className="form" onSubmit={event => {
        event.preventDefault();
        if (editing === "digest") return;
        if (invalid) { setCheck(null); setEditing("invalid"); return; }
        setCheck({hash:pdfHash.trim().toLowerCase(), locale, request:++sequence.current});
      }}>
        <label>{zh?"报告语种（可选）":"Report language (optional)"}
          <select disabled={editing==="digest"} value={locale} onChange={event=>{
            const next = event.target.value;
            setLocale(next);
            if (check) setCheck({...check, locale:next, request:++sequence.current});
          }}>
            <option value="">{zh?"所有交付语种":"Any delivered language"}</option>
            <option value="en-US">{zh?"英文":"English"}</option>
            <option value="zh-CN">{zh?"简体中文":"Simplified Chinese"}</option>
          </select>
        </label>
        <label>{zh?"选择本地 PDF":"Select a PDF"}
          <input ref={fileInput} type="file" accept="application/pdf" onChange={event=>void onFileSelected(event.target.files?.[0])}/>
        </label>
        <label>{zh?"或粘贴 64 位十六进制 SHA-256 摘要":"Or paste a 64-character hexadecimal SHA-256 digest"}
          <input value={pdfHash} spellCheck={false} autoComplete="off" aria-invalid={editing==="invalid"}
            onChange={event=>edit(event.target.value)} placeholder="e.g. a1b2c3..."/>
        </label>
        {!check && (editing==="digest" ? <p role="status">{zh?"正在本机计算摘要…":"Computing the digest locally…"}</p> :
          editing==="failed" ? <p className="notice error" role="alert">{zh?
            "未能读取 PDF。请重新选择有效的 PDF 或粘贴 64 位 SHA-256 摘要。" :
            "Unable to read the PDF. Choose a valid PDF or paste a 64-character SHA-256 digest."}</p> :
          <p role={editing==="invalid"?"alert":"status"} className={editing==="invalid"?"notice error":"muted"}>
            {invalid ? (zh?"请输入完整的 64 位十六进制 SHA-256 摘要（0–9、a–f）。" :
              "Enter exactly 64 hexadecimal characters (0–9, a–f) for SHA-256.") :
              (zh?"新摘要尚未核验，请点击核验。":"This digest has not been verified. Select Verify SHA-256.")}
          </p>)}
        <div className="actions">
          <button type="submit" className="primary" disabled={editing==="digest"}>{zh?"核验 SHA-256":"Verify SHA-256"}</button>
          <button type="button" onClick={()=>{
            edit("");
            setLocale("");
            setCheck({hash:null, locale:"", request:sequence.current});
          }}>{zh?"清除并仅核验编号":"Clear and check code only"}</button>
        </div>
      </form>
    </Panel>
  </main>;
}
