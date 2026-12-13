"use client";

import { useRef, useState } from "react";
import { formatAiBillingMinor } from "./ai-billing-money";
import { Form, request, RequestError, text, type Row } from "./ui";

type Copy = (english: string, chinese: string) => string;
type Props = { row: Row; copy: Copy; refreshing: boolean; reload: () => void; notice: (message: string) => void };

function readLineDigest(fields: FormData, copy: Copy) {
  const supplied = text(fields, "source_line_sha256").toLowerCase();
  const computed = text(fields, "local_source_digest");
  if (Number(Boolean(supplied)) + Number(Boolean(computed)) !== 1) {
    throw new Error(copy("Enter one SHA-256 digest or select one redacted source file.", "请填写一份 SHA-256 摘要或选择一个已脱敏的来源文件，二选一。"));
  }
  const digest = supplied || computed;
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(copy("Enter a valid 64-character SHA-256 digest.", "请输入有效的 64 位 SHA-256 摘要。"));
  return digest;
}

function SourceDigestFields({ copy }: { copy: Copy }) {
  const [digest, setDigest] = useState("");
  const [digestError, setDigestError] = useState("");
  const revision = useRef(0);
  return <>
    <label>{copy("SHA-256 digest of the exact redacted evidence", "已脱敏原凭证的 SHA-256 摘要")}
      <input name="source_line_sha256" autoComplete="off" maxLength={64} pattern="[0-9A-Fa-f]{64}" />
    </label>
    <label>{copy("Or select the same redacted evidence file to compute its digest", "或选择同一份脱敏凭证文件，在本机计算摘要")}
      <input type="file" onChange={async e => {
        const current = ++revision.current;
        const file = e.currentTarget.files?.[0];
        setDigest("");
        setDigestError("");
        if (!file) return;
        if (file.size === 0 || file.size > 2 * 1024 * 1024) {
          setDigestError(copy("Choose a non-empty redacted file up to 2 MB.", "请选择不超过 2 MB 的非空脱敏文件。"));
          return;
        }
        try {
          const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
          if (current === revision.current) setDigest(Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join(""));
        } catch {
          if (current === revision.current) setDigestError(copy("This file could not be hashed.", "无法计算该文件的摘要。"));
        }
      }} />
    </label>
    <input type="hidden" name="local_source_digest" value={digest} />
    {digest && <p className="small" role="status">{copy("Local digest ready", "本机摘要已生成")}: <code style={{ overflowWrap: "anywhere" }}>{digest}</code></p>}
    {digestError && <p className="notice error" role="alert">{digestError}</p>}
    <p className="small muted">{copy(
      "The file stays on this device. Use one stable, redacted copy so both reviewers can reproduce the same digest; do not use credentials or customer records.",
      "文件不会上传。两位复核人员应使用同一份固定的脱敏文件，确保摘要可复算；不要使用密钥或客户资料。",
    )}</p>
  </>;
}

async function sendEvidence(path: string, payload: unknown, key: string | undefined, reload: () => void) {
  try {
    await request(path, "POST", payload, key);
  } catch (error) {
    if (error instanceof RequestError && (error.status === 409 || error.code === "STAFF_REAUTH_REQUIRED")) reload();
    throw error;
  }
  reload();
}

export function AiReservationEvidenceActions({ row, copy, refreshing, reload, notice }: Props) {
  const [outcome, setOutcome] = useState<"charged" | "confirmed_no_charge" | "">("");
  const [decision, setDecision] = useState<"confirm" | "reject" | "">("");
  const pending = row.pending_submission as Row | null | undefined;
  const hold = { reservation_id: row.reservation_id, instance_id: row.instance_id };
  return <>
    {row.can_submit_evidence === true && !pending && <Form idempotent disabled={refreshing}
      label={copy("Submit evidence for independent review", "提交凭证以供独立复核")}
      run={async (f, key) => {
        const selected = text(f, "outcome");
        const cents = selected === "confirmed_no_charge" ? 0 : Number(text(f, "billed_cents"));
        if ((selected !== "charged" && selected !== "confirmed_no_charge") ||
          !Number.isSafeInteger(cents) || cents < 0 || cents > 2147483647 || (selected === "charged" && cents === 0)) {
          throw new Error(copy("Choose a confirmed outcome and enter a valid amount in US cents.", "请选择已确认结果，并填写有效的美分整数金额。"));
        }
        await sendEvidence("/staff/admin/ai/costs/evidence", {
          ...hold, recovery_audit_id: String(row.recovery_audit_id),
          provider_invoice_ref: text(f, "provider_invoice_ref"),
          provider_line_ref: text(f, "provider_line_ref"),
          provider_attempt_ref: text(f, "provider_attempt_ref"),
          source_kind: text(f, "source_kind"),
          billing_period: text(f, "billing_period"),
          currency: "USD", outcome: selected, billed_cents: cents,
          source_line_sha256: readLineDigest(f, copy),
        }, key, reload);
        notice(copy("Evidence submitted for another reviewer. The hold has not been released or reconciled.", "凭证已提交，等另一位人员复核。预占金额未释放或核销。"));
      }}>
      <p className="small muted">{copy(
        "Submit only if the provider record uniquely identifies this attempt. An uncertain match must remain unresolved.",
        "仅在供应商原始记录可唯一对应本次尝试时提交。无法确认同一次尝试时，请保留待核状态。",
      )}</p>
      <label>{copy("Source document type", "来源凭证类型")}
        <select name="source_kind" required defaultValue="">
          <option value="" disabled>{copy("Select a type", "请选择类型")}</option>
          <option value="provider_statement">{copy("Provider statement", "供应商账单")}</option>
          <option value="provider_confirmation">{copy("Provider confirmation", "供应商书面确认")}</option>
        </select>
      </label>
      <label>{copy("Statement or confirmation reference", "账单或确认单编号")}<input name="provider_invoice_ref" required pattern="[A-Za-z0-9][A-Za-z0-9._:\-]{0,127}" maxLength={128} /></label>
      <label>{copy("Evidence line reference", "凭证明细行编号")}<input name="provider_line_ref" required pattern="[A-Za-z0-9][A-Za-z0-9._:\-]{0,127}" maxLength={128} /></label>
      <label>{copy("Provider attempt reference", "供应商本次尝试编号")}<input name="provider_attempt_ref" required pattern="[A-Za-z0-9][A-Za-z0-9._:\-]{0,127}" maxLength={128} /></label>
      <label>{copy("Billing period (YYYY-MM)", "账期（YYYY-MM）")}<input name="billing_period" required placeholder="YYYY-MM" pattern="[0-9]{4}-(0[1-9]|1[0-2])" maxLength={7} /></label>
      <label>{copy("Documented outcome", "凭证确认的结果")}
        <select name="outcome" required value={outcome} onChange={e => setOutcome(e.target.value as typeof outcome)}>
          <option value="" disabled>{copy("Select outcome", "请选择结果")}</option>
          <option value="charged">{copy("Provider billed this attempt", "供应商已对本次尝试计费")}</option>
          <option value="confirmed_no_charge">{copy("Provider explicitly confirmed no charge", "供应商明确确认本次未收费")}</option>
        </select>
      </label>
      {outcome === "charged" && <label>{copy("Amount in US cents", "金额（美分整数）")}<input type="number" name="billed_cents" required min={1} max={2147483647} step={1} /></label>}
      <SourceDigestFields copy={copy} />
    </Form>}
    {pending && <>
      <dl className="small">
        <dt>{copy("Evidence awaiting independent review", "等待独立复核的凭证")}</dt>
        <dd><code>{String(pending.provider_invoice_ref)} / {String(pending.provider_line_ref)}</code></dd>
        <dt>{copy("Declared source and billing period", "登记的来源及账期")}</dt>
        <dd>{pending.source_kind === "provider_statement" ? copy("Provider statement", "供应商账单")
          : pending.source_kind === "provider_confirmation" ? copy("Provider confirmation", "供应商书面确认")
          : copy("Source not identified", "来源未标明")}{" · "}{String(pending.billing_period ?? "—")}</dd>
        <dt>{copy("Declared result and amount", "登记的结果及金额")}</dt>
        <dd>{pending.outcome === "confirmed_no_charge" ? copy("Provider confirmed no charge", "供应商确认未收费")
          : pending.outcome === "charged" ? copy("Provider charged this attempt", "供应商对本次尝试计费")
          : copy("Outcome not identified", "结果未标明")}{" · "}{formatAiBillingMinor(pending.billed_cents, pending.currency, copy)}</dd>
      </dl>
      {pending.can_review === true ? <Form idempotent disabled={refreshing}
        label={copy("Record independent review", "记录独立复核决定")}
        run={async (f, key) => {
          const action = text(f, "decision");
          let review: Record<string, unknown> = { ...hold, submission_id: pending.submission_id, decision: action };
          if (action === "confirm") {
            if (f.get("exact") !== "on") throw Error(copy("Confirm the provider record identifies this exact attempt.", "请确认供应商原始记录可唯一对应这次尝试。"));
            review = { ...review, confirmed_exact_attempt: true, provider_attempt_ref: text(f, "provider_attempt_ref"),
              source_line_sha256: readLineDigest(f, copy) };
          } else if (action === "reject") {
            review = { ...review, reason_code: text(f, "reason_code") };
          } else throw new Error(copy("Choose a review outcome.", "请选择复核决定。"));
          await sendEvidence("/staff/admin/ai/costs/evidence/review", review, key, reload);
          notice(action === "confirm" ? copy("Manual verification recorded. Reconciliation is a separate action.", "独立人工复核已记录。费用核销需另行确认。")
            : copy("Evidence rejected. The unresolved hold was retained.", "凭证已驳回，仍保留待核预占。"));
        }}>
        <label>{copy("Review result", "复核决定")}
          <select name="decision" required value={decision} onChange={e => setDecision(e.target.value as typeof decision)}>
            <option value="" disabled>{copy("Select result", "请选择决定")}</option>
            <option value="confirm">{copy("Confirm exact provider evidence", "确认供应商凭证能唯一对应本次尝试")}</option>
            <option value="reject">{copy("Reject evidence", "驳回凭证")}</option>
          </select>
        </label>
        {decision === "confirm" && <>
          <label>{copy("Independently enter the attempt reference from the provider", "从供应商原始记录独立填写本次尝试编号")}
            <input name="provider_attempt_ref" required pattern="[A-Za-z0-9][A-Za-z0-9._:\-]{0,127}" maxLength={128} />
          </label>
          <SourceDigestFields copy={copy} />
          <label><input name="exact" type="checkbox" required />{" "}{copy("I verified the source, exact attempt, billing period and amount.", "我已核对供应商原始凭证、唯一对应的尝试、账期和金额。")}</label>
        </>}
        {decision === "reject" && <label>{copy("Reason", "驳回原因")}
          <select name="reason_code" required defaultValue="">
            <option value="" disabled>{copy("Select reason", "请选择原因")}</option>
            <option value="ambiguous_attempt">{copy("Exact attempt cannot be established", "不能确定对应同一次尝试")}</option>
            <option value="source_mismatch">{copy("Source does not match", "来源凭证不匹配")}</option>
            <option value="amount_mismatch">{copy("Amount does not match", "金额不匹配")}</option>
            <option value="invalid_evidence">{copy("Evidence is invalid", "凭证无效")}</option>
          </select>
        </label>}
      </Form> : <p className="small muted">{copy("A different authorized employee must review this submission.", "此凭证必须由另一名有权限的员工复核。")}</p>}
    </>}
  </>;
}
