"use client";

import Link from "next/link";
import { formatAiBillingMinor } from "./ai-billing-money";
import { AiReservationEvidenceActions } from "./ai-reservation-evidence-actions";
import { useState } from "react";
import { useLocale } from "./i18n-client";
import { ErrorBlock, Form, request, RequestError, stamp, Table, Tag, useLoad, type Row } from "./ui";

export function AiReservationReview({ ledger, returnTo }: {
  ledger: ReturnType<typeof useLoad>;
  returnTo: "/admin/finance" | "/admin/integrations/ai";
}) {
  const { locale } = useLocale();
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const [billingNotice, setBillingNotice] = useState<string | null>(null);
  return <>

    {returnTo === "/admin/finance" && <p className="small">
      <Link href="/admin/exceptions#ai-profit-costs">{copy("View AI expenses in operating profit", "查看经营利润中的 AI 费用")}</Link>
    </p>}
  {ledger.error && <ErrorBlock error={ledger.error} />}
  {ledger.data?.finance_reauth_required && (
    <p className="notice">
      {copy("Verify your identity again to view individual billing records.", "请重新验证员工身份，再查看逐笔费用记录。")}{" "}
      <Link href={`/staff/login?next=${encodeURIComponent(returnTo)}`}>{copy("Verify identity", "重新验证")}</Link>
    </p>
  )}
  {billingNotice && <p className="notice" role="status">{billingNotice}</p>}
  {!ledger.error && !ledger.data?.finance_reauth_required &&
    Array.isArray(ledger.data?.open_reservations) && (
    <section aria-label={copy("Unresolved budget reservations", "尚待核对的费用预占")}>
      <h3>{copy("Unresolved budget reservations", "尚待核对的费用预占")}</h3>
      <p className="muted">{copy(
        "No response does not mean no charge. A hold is reconciled only against a verified statement line. This does not send a new translation or charge a customer.",
        "没有回执不等于没有费用。只有已核实的账单明细才能核销；此操作不会重新发送翻译或向客户扣费。",
      )}</p>
      {!ledger.data.open_reservations.length && <p>{copy("No matching reservations are pending.", "暂无符合条件的待核预占。")}</p>}
      {ledger.data.open_reservations.map((row: Row) => {
        const ready = row.reconciliation_state === "ready" && typeof row.evidence_id === "string" && row.evidence_id.length > 0;
        const noCharge = row.outcome === "confirmed_no_charge";
        const charged = row.outcome === "charged";
        const status = ({
          ready: copy("Verified statement line available", "有已核实账单明细"),
          pending_review: copy("Awaiting independent review", "等待独立复核"),
          evidence_required: copy("Verified statement evidence required", "缺少已核实账单凭证"),
          budget_unit_unverified: copy("Budget currency or rate not verified", "预算币种或费率未核实"),
          receipt_reference_conflict: copy("Provider receipt does not match the reviewed reference", "供应商回执与已核验引用冲突"),
          invoice_scope_conflict: copy("Statement line does not match this reservation", "账单明细与此预占不匹配"),
        } as Record<string, string>)[String(row.reconciliation_state)] ??
          copy("Pending verification", "待核实");
        return <details className="card" key={String(row.reservation_id)}>
          <summary><code>{String(row.reservation_id)}</code>{" · "}<Tag>{status}</Tag></summary>
          <dl>
            <dt>{copy("Provider instance / translation job", "供应商实例 / 翻译任务")}</dt>
            <dd><code>{String(row.instance_id)} / {String(row.job_id)}</code></dd>
            <dt>{copy("Attempt / route", "尝试 / 通道")}</dt>
            <dd>{String(row.attempt)} / {row.leg === "fallback" ? copy("Backup", "备用") : copy("Primary", "主通道")}</dd>
            <dt>{copy("Budget date / reserved amount", "预算日期 / 预留金额")}</dt>
            <dd>{String(row.period_day)} / {formatAiBillingMinor(row.reserved_cents, row.budget_currency, copy)}</dd>
          {row.receipt_invocation_id && <>
              <dt>{copy("Provider receipt", "供应商回执")}</dt>
              <dd><code>{String(row.receipt_invocation_id)}</code>{" · "}
                {row.reconciliation_state === "receipt_reference_conflict"
                  ? copy("Reference mismatch; do not reconcile.", "引用不匹配，不得核销。")
                  : copy("Received. The verified statement has not been reconciled yet.", "已收到回执，尚未按已核实账单核销。")}</dd>
            </>}
            {row.evidence_id && <>
              <dt>{copy("Verified statement and line", "已核实账单和明细编号")}</dt>
              <dd><code>{String(row.provider_invoice_ref ?? "—")} / {String(row.provider_line_ref ?? "—")}</code></dd>
              <dt>{copy("Statement billing period", "供应商账单账期")}</dt>
              <dd>{String(row.billing_period ?? "—")}</dd>
              <dt>{copy("Statement outcome / amount", "账单结果 / 金额")}</dt>
              <dd>{noCharge ? copy("Provider confirmed no charge", "供应商已确认未收费")
                : charged ? copy("Charge recorded", "账单已记录收费") : copy("Not verified", "未核实")}
                {row.billed_cents != null ? <>{" · "}{formatAiBillingMinor(row.billed_cents, row.currency, copy)}</> : null}</dd>
            </>}
          </dl>
          {row.evidence_source === "manual_verified" && <p className="small">{copy("Verified independently by staff, not automatically by the provider.", "此凭证由员工独立人工复核，不是供应商自动验真。")}</p>}
          <AiReservationEvidenceActions key={String(row.pending_submission?.submission_id ?? row.reservation_id)} row={row} copy={copy} refreshing={ledger.refreshing} reload={ledger.reload} notice={setBillingNotice} />
          {ready && (noCharge || charged) && <Form
            key={String(row.evidence_id)} idempotent disabled={ledger.refreshing}
            label={noCharge ? copy("Release the verified no-charge hold", "释放已确认未收费的预占")
              : copy("Reconcile against this statement line", "按此账单明细核销")}
            run={async (fields, key) => {
              if (!ready || fields.get("reviewed") !== "on") throw Error(copy("Confirm you reviewed this statement line.", "请确认已核对这条账单明细。"));
              setBillingNotice(null);
              try {
                await request("/staff/admin/ai/costs/reconcile", "POST", {
                  instance_id: row.instance_id,
                  reservation_id: row.reservation_id,
                  evidence_id: row.evidence_id,
                }, key);
              } catch (error) {
                if (error instanceof RequestError && error.status === 409) ledger.reload();
                if (error instanceof RequestError && error.code === "STAFF_REAUTH_REQUIRED") ledger.reload();
                throw error;
              }
              setBillingNotice(noCharge ? copy("The verified no-charge hold was released.", "已释放确认未收费的预占。")
                : copy("The reservation was reconciled against the verified statement line.", "已按核实的账单明细核销预占。"));
              ledger.reload();
            }}>
            <label><input name="reviewed" type="checkbox" required />{" "}
              {copy("I verified the reservation and statement line above.", "我已核对上方预占和账单明细。")}
            </label>
          </Form>}
        </details>;
      })}
    </section>
  )}
    {!ledger.error && !ledger.data?.finance_reauth_required &&
      Array.isArray(ledger.data?.adjustments) && (
      <section aria-label={copy("Reconciled reservation history", "费用预占核销历史")}>
        <h3>{copy("Reconciled reservation history", "费用预占核销历史")}</h3>
        <Table
          headers={[
            copy("Reservation", "预占编号"), copy("Statement and line", "账单及明细行"),
            copy("Actual provider amount", "供应商实账"),
            copy("Outcome", "核销结果"), copy("Evidence provenance", "凭证来源"), copy("Period / recorded time", "账期 / 入账时间"),
          ]}
          empty={copy("No reconciled reservation records.", "暂无已经核销的预占。")}
          rows={ledger.data.adjustments.filter((entry: Row) => typeof entry.reservation_id === "string" && entry.reservation_id)
            .map((entry: Row) => [
              <code key="reservation">{entry.reservation_id}</code>,
              <code key="invoice">{entry.provider_invoice_ref ?? "—"} / {entry.provider_line_ref ?? "—"}</code>,
              formatAiBillingMinor(entry.billed_cents, entry.currency, copy),
              entry.outcome === "confirmed_no_charge" ? copy("Released; no charge verified", "已释放；经查未收费")
                : entry.outcome === "charged" ? copy("Charged; reconciled", "已收费；已核销")
                : copy("Reconciled", "已核销"),
              entry.evidence_source === "manual_verified" ? copy("Independently reviewed by staff", "员工独立人工复核") : copy("Verification source not recorded", "未记录验真来源"),
              String(entry.billing_period ?? "—") + " / " + (entry.created_at ? stamp(entry.created_at) : "—"),
            ])}
        />
      </section>
    )}
    {!ledger.error && !ledger.data?.finance_reauth_required &&
      Array.isArray(ledger.data?.superseded_submissions) && ledger.data.superseded_submissions.length > 0 && (
      <section aria-label={copy("Manual submissions superseded by a receipt", "因收到回执而失效的人工登记")}>
        <h3>{copy("Manual submissions superseded by a receipt", "因收到回执而失效的人工登记")}</h3>
        <p className="muted">{copy("These submissions can no longer be approved. Use the provider receipt for any remaining billing review.", "此处登记不可再批准。若仍需费用核对，请按收到的供应商回执处理。")}</p>
        <Table
          headers={[copy("Reservation","预占编号"),copy("Submission","原登记"),copy("Receipt","供应商回执"),copy("Superseded at","失效时间")]}
          rows={ledger.data.superseded_submissions.map((row: Row) => [
            <code key="reserve">{String(row.reservation_id)}</code>,
            <code key="submission">{String(row.submission_id)}</code>,
            <code key="receipt">{String(row.invocation_id)}</code>,
            row.superseded_at ? stamp(row.superseded_at) : "—",
          ])}
        />
      </section>
    )}
  </>;
}
