"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { linkedMismatch, missingComparisonPosition } from "./order-action-targets";
import { useState } from "react";
import { Empty, ErrorBlock, Field, Form, MediaButton, Panel, request, Select, stamp, Tag, text, useLoad, type Row } from "./ui";
import { StatusBanner } from "./admin-labels";

const exceptionLabels:Record<string,[string,string]>={
  open:["Open","待处理"],waiting_internal:["Under review","内部处理中"],waiting_customer:["Awaiting reply","待您回复"],
  resolved:["Resolved","已解决"],closed:["Closed","已关闭"],receipt_mismatch:["Receipt mismatch","实收不符"],
  quantity_discrepancy:["Quantity mismatch","数量不符"],identity_mismatch:["Item mismatch","实物不符"],
  damage_or_loss:["Damage or loss","损坏或丢失"],damaged_outer:["Damaged carton","外箱破损"],
  damaged_item:["Damaged item","实物受损"],wrong_item:["Wrong item","错货"],mislabelled_item:["Wrong label","标签有误"],
  shortage:["Shortage","短少"],shortage_confirmed:["Confirmed shortage","已确认短少"],
  overage:["Extra items","多收"],overage_uncommissioned:["Unassigned extra items","多收实物待归属"],
  missing_component:["Missing part","缺少部件"],duplicate_waybill_scan:["Repeated scan","运单重复扫描"],
  unmatched_parcel:["Unmatched parcel","包裹未匹配"],measurement_dispute:["Inspection dispute","质检异议"],
  label_photo:["Label photo","标签照片"],intake_outer:["Carton photo","外箱照片"],attachment:["Attachment","附件"],
  ready:["Ready","可用"],available:["Available","可用"],pending:["Pending","待核对"],verified:["Verified","已核对"],
};

export function CustomerOrderExceptionDetail({ orderRef, exceptionId }: { orderRef: string; exceptionId: string }) {
  const { data, error, reload } = useLoad(`/orders/${encodeURIComponent(orderRef)}/exceptions/${encodeURIComponent(exceptionId)}`, {clearOnDenied: true});
  const zh=useLocale().locale==="zh-CN";
  const copy=(en:string,cn:string)=>zh?cn:en;
  const label=(code:string)=>exceptionLabels[code]?.[zh?1:0]??copy("See details","查看详情");
  const candidate=data?.exception?.order_id===data?.order?.id&&
    (data?.exception?.category==="receipt_mismatch"||data?.exception?.exception_type==="shortage_confirmed")&&data?.order?.id;
  const scope=useLoad(candidate?`/orders/${candidate}/scope-revisions`:null);
  const target=scope.error||scope.refreshing?undefined:linkedMismatch(data,scope.data);
  const missing=scope.error||scope.refreshing?undefined:missingComparisonPosition(data,scope.data);
  const [msg, setMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");

  if (error) return <ErrorBlock error={error} />;
  const detail = data as Row | undefined;
  if (!detail) return <p role="status">{copy("Loading discrepancy details…","正在读取异常详情…")}</p>;

  const order = detail.order as Row;
  const exc = detail.exception as Row;
  const blocks: Row[] = (detail.order_blocks ?? []).filter((b:Row)=>!b.resolved_at);
  // Only the order-scoped publication DTO can power the viewer. A raw
  // evidence ID in a ticket, note or legacy parcel summary is not a grant.
  const exactOrder = !!order.id && exc.order_id === order.id &&
    (order.public_no === orderRef || order.id === orderRef.toLowerCase()) &&
    exc.id === exceptionId.toLowerCase() && (detail.kind === "receiving_exception" || detail.kind === "ticket");
  const media: Row[] = Array.isArray(detail.evidence_media) ? detail.evidence_media : [];
  const photoIds: string[] = exactOrder ? media
    .filter(m => m.kind === "label_photo" && m.status === "ready")
    .map(m => m.id) : [];
  const otherEvidence = media.filter(m => m.kind !== "label_photo");
  const evidenceCount = photoIds.length + otherEvidence.length;

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("Review order discrepancy","核对订单异常")}</h1>
          <p className="muted">
            {copy("Order","订单")} <span className="code">{order.public_no}</span> · {copy("Case","工单")}{" "}
            <span className="code">{exc.ticket_no ?? exc.public_no ?? exc.package_code ?? "—"}</span>
          </p>
        </div>
        <div className="head-actions">
          <Link className="button" href={`/orders/${encodeURIComponent(order.public_no)}`}>
            {copy("Back to order","返回订单")}
          </Link>
        </div>
      </div>

      {errMsg && (
        <StatusBanner tone="error" title={copy("Action blocked","操作未完成")}>
          {errMsg}
        </StatusBanner>
      )}
      {msg && (
        <StatusBanner tone="success" title={copy("Decision recorded","已记录处理决定")}>
          {msg}
        </StatusBanner>
      )}

      <div className="grid cols2" style={{ alignItems: "start" }}>
        <Panel title={copy("Observed Discrepancy & Impact Preview","实收异常与影响")}>
          <p>
            <strong>{copy("Type:","类型：")}</strong> <Tag tone="red">{label(exc.exception_type??exc.details?.exception_type??exc.details?.discrepancy_kind??exc.details?.discrepancy_type??exc.category)}</Tag> ·{" "}
            <strong>{copy("Status:","状态：")}</strong> <Tag tone={exc.status === "resolved" || exc.state === "resolved" ? "green" : "yellow"}>{label(exc.status??exc.state)}</Tag>
          </p>
          <p>{exc.observed_summary ?? exc.subject ?? "—"}</p>
          {exc.expected_qty != null && (
            <p className="small muted">
              {copy("Declared: ","申报数量：")}{exc.expected_qty} · {copy("Received: ","实收数量：")}{exc.actual_qty ?? "—"}
            </p>
          )}
          <p className="small muted">{copy("Updated: ","更新于：")}{stamp(exc.updated_at ?? exc.created_at)}</p>

          <h3>{copy("Active order holds","当前订单暂停原因")}</h3>
          {blocks.length === 0 ? (
            <Empty>{copy("No active order holds.","当前订单未暂停。")}</Empty>
          ) : (
            <ul>{blocks.map(b=><li key={b.id}><Tag tone="red">{label(b.reason)}</Tag> {stamp(b.opened_at)}</li>)}</ul>
          )}

          <h3>{copy("Warehouse evidence","仓库凭证")} ({evidenceCount})</h3>
          {!evidenceCount && (
            <Empty>{copy("No warehouse evidence has been shared for this discrepancy.","此异常暂无已向您公开的仓库凭证。")}</Empty>
          )}
          {photoIds.length > 0 && (
            <MediaButton
              key={[order.id, exc.id, ...photoIds].join(":")}
              ids={photoIds}
              sm={false}
              labels={photoIds.map((_, i) => copy(`Receiving photo ${i + 1}`, `收货现场照片 ${i + 1}`))}
              label={copy(`View receiving photos (${photoIds.length})`, `查看收货现场照片（${photoIds.length}）`)}
            />
          )}
          {otherEvidence.length > 0 && (
            <ul>
              {otherEvidence.map(m => (
                <li key={m.id}>{label(m.kind)} · {label(m.status)}</li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title={copy("Customer Authorization & Scope Options","客户授权与范围选择")}>
          {candidate&&scope.error&&<><ErrorBlock error={scope.error}/><button onClick={scope.reload}>{zh?"重新读取样品":"Reload sample"}</button></>}
          {target&&<Form key={target.item_id} idempotent
            label={zh?"提交差异处理决定":"Submit Mismatch Response"}
            run={async (f,key) => {
              setErrMsg("");
              setMsg("");
              const decision = text(f, "decision");
              const note = text(f, "note").trim();
              try {
                await request(`/orders/${order.id}/mismatch-response`, "POST", {
                  revision: order.revision,
                  expected_item_id:target.id,item_id:target.item_id,decision,
                  ...(note ? { note } : {}),
                },key);
                scope.reload();
                setMsg(zh?"已提交本件样品的差异处理决定。":"Submitted the decision for this sample.");
                reload();
              } catch (err) {
                setErrMsg(err instanceof Error ? err.message : copy("Failed to submit decision","决定提交失败"));
              }
            }}
          >
            <Select
              name="decision"
              label={zh?"处理决定":"Decision"}
              value="proceed_as_received"
              choices={[
                { id: "proceed_as_received", label: zh?"按实收样品质检":"Accept observed physical unit" },
                { id: "replace_sample", label: zh?"申请替换样品":"Request replacement sample" },
                { id: "return_sample", label: zh?"退回相关样品给卖家":"Return affected sample to seller" },
              ]}
            />
            <Field name="note" label={zh?"说明或备注":"Instructions / note"} required={false} />
          </Form>}

          {missing&&<Form key={missing.id} idempotent
            label={copy("Convert this three-sample comparison to two","将本次三样对比改为两样对比")}
            run={async (f,key) => {
              setErrMsg("");setMsg("");
              const reason=text(f,"reason").trim();
              await request(`/orders/${order.id}/convert-to-two`, "POST", {
                revision:order.revision,expected_item_id:missing.id,...(reason?{reason}:{}),
              },key);
              setMsg(copy("Comparison changed to two samples.","已改为两样对比。"));
              scope.reload();reload();
            }}
          >
            <p>{copy("Exclude the missing sample: ","将排除未到货样品：")}
              {missing.declared_fields?.sample_code??missing.declared_fields?.label??"#"+missing.position}</p>
            <Field name="reason" label={copy("Reason for conversion","转换原因")} required={false} />
          </Form>}
          {!target&&!missing&&!scope.refreshing&&
            <p>{copy("No sample decision is available on this record.","当前记录暂无可提交的样品处理决定。")}</p>}
          {(exc.ticket_id||detail.kind==="ticket")&&<Link className="button" href={"/support/cases/"+(exc.ticket_id??exc.id)}>
            {copy("Review the support case","查看客服工单")}</Link>}
        </Panel>
      </div>
    </>
  );
}
