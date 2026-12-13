"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { linkedMismatch } from "./order-action-targets";
import { useState } from "react";
import { Empty, ErrorBlock, Field, Form, Panel, request, Select, stamp, Tag, text, useLoad, type Row } from "./ui";
import { StatusBanner } from "./admin-labels";

export function CustomerOrderExceptionDetail({ orderRef, exceptionId }: { orderRef: string; exceptionId: string }) {
  const { data, error, reload } = useLoad(`/orders/${encodeURIComponent(orderRef)}/exceptions/${encodeURIComponent(exceptionId)}`);
  const zh=useLocale().locale==="zh-CN";
  const candidate=data?.kind==="ticket"&&data.exception?.category==="receipt_mismatch"&&data.order?.id;
  const scope=useLoad(candidate?`/orders/${candidate}/scope-revisions`:null);
  const target=scope.error||scope.refreshing?undefined:linkedMismatch(data,scope.data);
  const [msg, setMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");

  if (error) return <ErrorBlock error={error} />;
  const detail = data as Row | undefined;
  if (!detail) return <p role="status">Loading order discrepancy details...</p>;

  const order = detail.order as Row;
  const exc = detail.exception as Row;
  const blocks: Row[] = detail.order_blocks ?? [];
  const media: Row[] = detail.evidence_media ?? [];

  return (
    <>
      <div className="page-head row">
        <div>
          <p className="eyebrow">PAGE-C08 / ORDER EXCEPTION & SCOPE DECISION</p>
          <h1>Order Discrepancy & Exception Decision</h1>
          <p className="muted">
            Order <span className="code">{order.public_no}</span> · Case{" "}
            <span className="code">{exc.ticket_no ?? exc.public_no ?? exc.id}</span>
          </p>
        </div>
        <div className="head-actions">
          <Link className="button" href={`/orders/${encodeURIComponent(order.public_no)}`}>
            Back to Order
          </Link>
        </div>
      </div>

      {errMsg && (
        <StatusBanner tone="error" title="Action blocked">
          {errMsg}
        </StatusBanner>
      )}
      {msg && (
        <StatusBanner tone="success" title="Decision recorded">
          {msg}
        </StatusBanner>
      )}

      <div className="grid cols2" style={{ alignItems: "start" }}>
        <Panel title="Observed Discrepancy & Impact Preview">
          <p>
            <strong>Type:</strong> <Tag tone="red">{exc.exception_type ?? exc.category}</Tag> ·{" "}
            <strong>Status:</strong> <Tag tone={exc.status === "resolved" || exc.state === "resolved" ? "green" : "yellow"}>{exc.status ?? exc.state}</Tag>
          </p>
          <p>{exc.observed_summary ?? exc.subject ?? "—"}</p>
          {exc.expected_qty != null && (
            <p className="small muted">
              Declared quantity: {exc.expected_qty} · Observed quantity: {exc.actual_qty ?? "—"}
            </p>
          )}
          <p className="small muted">Updated at {stamp(exc.updated_at ?? exc.created_at)}</p>

          <h3>Active Order Holds / Blocks</h3>
          {blocks.length === 0 ? (
            <Empty>No active order blocks on {order.public_no}.</Empty>
          ) : (
            <TableBlockList blocks={blocks} />
          )}

          <h3>Warehouse Evidence Files ({media.length})</h3>
          {media.length === 0 ? (
            <Empty>No warehouse photo assets attached to this discrepancy record.</Empty>
          ) : (
            <ul>
              {media.map((m) => (
                <li key={m.id} className="code">
                  {m.kind} · {m.sha256.slice(0, 12)}… ({m.status})
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Customer Authorization & Scope Options">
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
                setMsg(zh?"已提交本件样品的差异处理决定。":`Submitted discrepancy decision: ${decision}.`);
                reload();
              } catch (err) {
                setErrMsg(err instanceof Error ? err.message : "Failed to submit decision");
              }
            }}
          >
            <Select
              name="decision"
              label={zh?"处理决定":"Decision"}
              value="proceed_as_received"
              choices={[
                { id: "proceed_as_received", label: zh?"按实收样品质检":"Accept observed physical unit (proceed_as_received)" },
                { id: "replace_sample", label: zh?"申请替换样品":"Request replacement sample (replace_sample)" },
                { id: "return_sample", label: zh?"退回相关样品给卖家":"Return affected sample to seller (return_sample)" },
              ]}
            />
            <Field name="note" label={zh?"说明或备注":"Instructions / note"} required={false} />
          </Form>}

          <hr className="sep" />

          <Form
            label="Convert 3-Sample Compare to 2-Sample (When 3rd Sample Short)"
            run={async (f) => {
              setErrMsg("");
              setMsg("");
              const dropLabel = text(f, "drop_label").trim();
              const reason = text(f, "reason").trim();
              try {
                await request(`/orders/${order.id}/convert-to-two`, "POST", {
                  revision: order.revision,
                  ...(dropLabel ? { drop_label: dropLabel } : {}),
                  ...(reason ? { reason } : {}),
                });
                setMsg("Converted 3-sample compare scope to 2-sample comparison.");
                reload();
              } catch (err) {
                setErrMsg(err instanceof Error ? err.message : "Cannot convert to two-sample compare");
              }
            }}
          >
            <Field name="drop_label" label="Missing sample label to exclude" required={false} />
            <Field name="reason" label="Conversion reason" required={false} />
          </Form>
        </Panel>
      </div>
    </>
  );
}

function TableBlockList({ blocks }: { blocks: Row[] }) {
  return (
    <ul>
      {blocks.map((b) => (
        <li key={b.id}>
          <Tag tone={b.resolved_at ? "green" : "red"}>{b.reason}</Tag>{" "}
          <span className="code">{b.object_key}</span>{" "}
          <small className="muted">{b.resolved_at ? `Resolved ${stamp(b.resolved_at)}` : "Open hold"}</small>
        </li>
      ))}
    </ul>
  );
}
