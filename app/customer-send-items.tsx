"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Action, Empty, ErrorBlock, Panel, request, Table, Tag, useLoad, useWorkspaceStamp, type Row } from "./ui";

type ParcelDraft = {
  tracking_no: string;
  carrier_code: string;
  service_group_ids: string[];
  expected_parcel_qty: string;
  supplier_alias: string;
  po_ref: string;
  purchase_material_ids: string[];
  customer_note: string;
};

function makeDraftParcel(defaultGroupIds: string[]): ParcelDraft {
  return {
    tracking_no: "",
    carrier_code: "",
    service_group_ids: defaultGroupIds,
    expected_parcel_qty: "",
    supplier_alias: "",
    po_ref: "",
    purchase_material_ids: [],
    customer_note: "",
  };
}

function sendItemsStatusTone(status?: string): "green" | "yellow" | "blue" | "red" | "gray" | "outline" {
  switch (status) {
    case "report_ready":
    case "ready_for_inspection":
      return "green";
    case "action_required":
      return "red";
    case "awaiting_tracking":
    case "partially_arrived":
      return "yellow";
    case "awaiting_payment":
      return "gray";
    default:
      return "blue";
  }
}

export function CustomerSendItemsPanel({
  orderId,
  orderPublicNo,
  onUpdated,
}: {
  orderId: string;
  orderPublicNo: string;
  onUpdated?: () => void;
}) {
  const stamp = useWorkspaceStamp();
  const ctx = useLoad("/orders/" + encodeURIComponent(orderId) + "/send-items");
  const carriers = useLoad("/carriers");

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Batch delivery preferences state
  const [allowPartial, setAllowPartial] = useState<boolean>(true);
  const [batchMode, setBatchMode] = useState<"independent_first" | "wait_for_all">("independent_first");
  const [trackingPending, setTrackingPending] = useState<boolean>(false);
  const [shippingNote, setShippingNote] = useState<string>("");

  // Multi-parcel add drafts
  const [draftParcels, setDraftParcels] = useState<ParcelDraft[]>([makeDraftParcel([])]);

  // Link unlinked parcel state
  const [linkAdviceId, setLinkAdviceId] = useState<string>("");
  const [linkGroupIds, setLinkGroupIds] = useState<string[]>([]);
  const [linkExpectedQty, setLinkExpectedQty] = useState<string>("");
  const [linkSupplierAlias, setLinkSupplierAlias] = useState<string>("");
  const [linkPoRef, setLinkPoRef] = useState<string>("");

  // Existing parcel binding edits
  const [editingAdviceId, setEditingAdviceId] = useState<string | null>(null);
  const [editGroupIds, setEditGroupIds] = useState<string[]>([]);
  const [editExpectedQty, setEditExpectedQty] = useState<string>("");
  const [editSupplierAlias, setEditSupplierAlias] = useState<string>("");
  const [editPoRef, setEditPoRef] = useState<string>("");

  // Photo attribution split assignments: requestId -> { orderId -> qtyString }
  const [attrSplitQtys, setAttrSplitQtys] = useState<Record<string, Record<string, string>>>({});
  const [attrReason, setAttrReason] = useState<Record<string, string>>({});

  // Unclaimed parcel self-claim state
  const [claimTracking, setClaimTracking] = useState("");
  const [claimCarrier, setClaimCarrier] = useState("");
  const [claimMaterialId, setClaimMaterialId] = useState("");
  const [claimPhotoFile, setClaimPhotoFile] = useState<File | null>(null);
  const [claimNote, setClaimNote] = useState("");

  // Controlled pre-report exit request state
  const [exitReason, setExitReason] = useState<
    "wrong_item" | "cancelled_before_inspection" | "uncommissioned_extra" | "seller_return_deadline" | "cannot_inspect"
  >("wrong_item");
  const [exitAction, setExitAction] = useState<"return_to_seller" | "forward_domestic" | "hold_uncommissioned">(
    "forward_domestic",
  );
  const [exitAdviceId, setExitAdviceId] = useState("");
  const [exitRecipient, setExitRecipient] = useState("");
  const [exitPhone, setExitPhone] = useState("");
  const [exitAddress, setExitAddress] = useState("");
  const [exitCustomerNote, setExitCustomerNote] = useState("");

  const data = ctx.data;
  const serviceGroups: Row[] = Array.isArray(data?.service_groups) ? data.service_groups : [];
  const purchaseMaterials: Row[] = Array.isArray(data?.purchase_materials) ? data.purchase_materials : [];
  const parcels: Row[] = Array.isArray(data?.parcels) ? data.parcels : [];
  const unlinkedParcels: Row[] = Array.isArray(data?.unlinked_parcels) ? data.unlinked_parcels : [];
  const pendingAttributions: Row[] = Array.isArray(data?.pending_attribution_requests)
    ? data.pending_attribution_requests
    : [];
  const exitRequests: Row[] = Array.isArray(data?.exit_requests) ? data.exit_requests : [];

  useEffect(() => {
    if (!data?.unlocked || !data?.preferences) return;
    setAllowPartial(Boolean(data.preferences.allow_partial_batch_inspection));
    setBatchMode(data.preferences.batch_delivery_mode === "wait_for_all" ? "wait_for_all" : "independent_first");
    setTrackingPending(Boolean(data.preferences.tracking_pending_declared));
    setShippingNote(data.preferences.customer_shipping_note ?? "");
    const firstGroupId = serviceGroups[0]?.id ? [String(serviceGroups[0].id)] : [];
    setDraftParcels((prev) =>
      prev.length === 1 && !prev[0].tracking_no && prev[0].service_group_ids.length === 0 && firstGroupId.length > 0
        ? [makeDraftParcel(firstGroupId)]
        : prev,
    );
    if (!linkGroupIds.length && firstGroupId.length > 0) {
      setLinkGroupIds(firstGroupId);
    }
  }, [data?.unlocked, data?.preferences, serviceGroups.length]);

  const reloadAll = () => {
    ctx.reload();
    onUpdated?.();
  };

  async function copyValue(key: string, textValue: string) {
    await navigator.clipboard.writeText(textValue);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2500);
  }

  function toggleId(list: string[], id: string): string[] {
    return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
  }

  if (ctx.error) {
    return (
      <Panel title="Send Your Items">
        <ErrorBlock error={ctx.error} />
        <button type="button" className="button sm" onClick={ctx.reload}>
          Retry Send Your Items
        </button>
      </Panel>
    );
  }

  if (!data) {
    return (
      <Panel title="Send Your Items">
        <p role="status">Loading post-payment shipping &amp; parcel instructions…</p>
      </Panel>
    );
  }

  if (!data.unlocked) {
    const genAddr = data.general_receiving?.warehouse_address;
    const genCode = data.general_receiving?.receiving_code;
    return (
      <>
        <Panel
          title="Step 4 · Send Your Items (Payment Required)"
          subtitle="Order-specific shipping instructions and service-group short codes unlock automatically after payment confirmation."
          badge={<Tag tone="gray">Awaiting payment</Tag>}
        >
          <p className="notice" role="status">
            Complete checkout payment for order <strong className="code">{orderPublicNo}</strong> to unlock batch short codes,
            supplier instruction templates, multi-parcel binding, and order-specific inbound preparation.
          </p>
          <div className="actions">
            <Link className="button primary" href={data.payment_page_path ?? `/orders/${orderPublicNo}/payment`}>
              Complete payment →
            </Link>
            <Link className="button" href={`/orders/${orderPublicNo}`}>
              Order Overview
            </Link>
          </div>
        </Panel>
        {(genCode || genAddr) && (
          <Panel
            title="General Account Receiving Code"
            subtitle="Your permanent receiving code can still be viewed here; do not assign order-specific group short codes before payment."
          >
            <div className="receiving-code">
              <span className="small muted">Permanent Personal Receiving Code</span>
              <strong className="code">{genCode ?? "—"}</strong>
            </div>
            {genAddr && (
              <dl className="def" style={{ marginTop: 10 }}>
                <dt>Default Warehouse Address</dt>
                <dd>
                  {genAddr.recipient} · {genAddr.phone} · {genAddr.address_zh}
                </dd>
              </dl>
            )}
          </Panel>
        )}
      </>
    );
  }

  const carrierChoices: { id: string; label: string }[] = Array.isArray(carriers.data?.carriers)
    ? carriers.data.carriers.map((c: Row) => ({
        id: String(c.code),
        label: `${c.labels?.en ?? c.name_en ?? c.code} (${c.code})`,
      }))
    : [];
  const recv = data.receiving ?? {};
  const currentAddr = recv.current_default_address;
  const frozenAddr = recv.order_frozen_snapshot;

  return (
    <>
      {actionNotice && (
        <p className="notice" role="status" style={{ marginBottom: 12 }}>
          {actionNotice}
        </p>
      )}

      <Panel
        title={`Step 4 · Send Your Items · ${orderPublicNo}`}
        subtitle={data.order?.next_step_cta ?? "Forward your warehouse receiving address to your supplier, or add seller tracking numbers."}
        badge={<Tag tone={sendItemsStatusTone(data.order?.send_items_status)}>{String(data.order?.send_items_status ?? "ready").replaceAll("_", " ")}</Tag>}
      >
        <div className="metrics" style={{ marginBottom: 10 }}>
          <div>
            <small className="muted">Paid At</small>
            <strong>{data.order?.paid_at ? stamp(data.order.paid_at) : "Confirmed"}</strong>
          </div>
          <div>
            <small className="muted">Service Groups</small>
            <strong>{serviceGroups.length}</strong>
          </div>
          <div>
            <small className="muted">Linked Parcels</small>
            <strong>{parcels.length}</strong>
          </div>
          <div>
            <small className="muted">Pending Attribution Checks</small>
            <strong>{pendingAttributions.length}</strong>
          </div>
        </div>
      </Panel>

      <Panel
        title="1. Chinese Warehouse Address & Supplier Copy Templates"
        subtitle="Suppliers only need your Chinese shipping address with your permanent receiving code. No special QC label or SKU barcoding is required."
        badge={recv.address_rotated ? <Tag tone="yellow">Address rotated</Tag> : <Tag tone="green">Active address</Tag>}
      >
        <div className="receiving-code" style={{ marginBottom: 10 }}>
          <span className="small muted">Permanent Receiving Code</span>
          <strong className="code">{recv.receiving_code}</strong>
          <Action
            sm
            run={async () => {
              await copyValue("code", String(recv.receiving_code ?? ""));
            }}
          >
            {copiedKey === "code" ? "Copied Code" : "Copy Receiving Code"}
          </Action>
        </div>

        {recv.address_rotated && (
          <div className="notice warning" role="status" style={{ marginBottom: 12 }}>
            <strong>Warehouse Address Updated:</strong> Existing in-transit parcels keep the historical shipping address snapshot below. Use the current default address for any new shipments.
          </div>
        )}

        {currentAddr && (
          <dl className="def" style={{ marginBottom: 12 }}>
            <dt>Current Default Warehouse Address (New Shipments)</dt>
            <dd>
              {currentAddr.recipient} · {currentAddr.phone} · {currentAddr.address_zh}@{recv.receiving_code}@【QCW质检仓·勿删】
            </dd>
          </dl>
        )}

        {frozenAddr && (
          <dl className="def" style={{ marginBottom: 12 }}>
            <dt>Order Payment-Time Frozen Snapshot ({(frozenAddr.snapshot_at ?? frozenAddr.captured_at) ? stamp(frozenAddr.snapshot_at ?? frozenAddr.captured_at) : "frozen"})</dt>
            <dd className="small muted">
              {frozenAddr.recipient} · {frozenAddr.phone} · {frozenAddr.address_zh}@{recv.receiving_code}
            </dd>
          </dl>
        )}

        <div className="grid2" style={{ gap: 12 }}>
          <div className="card" style={{ padding: 12 }}>
            <div className="row between" style={{ marginBottom: 6 }}>
              <strong className="small">Chinese Supplier Message (1688 / Taobao / WeChat)</strong>
              <Action
                sm
                primary
                run={async () => {
                  await copyValue("zh", String(recv.supplier_instructions_zh ?? ""));
                }}
              >
                {copiedKey === "zh" ? "Copied Chinese" : "Copy Chinese"}
              </Action>
            </div>
            <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: 0 }}>{recv.supplier_instructions_zh}</pre>
          </div>
          <div className="card" style={{ padding: 12 }}>
            <div className="row between" style={{ marginBottom: 6 }}>
              <strong className="small">English Supplier Instruction</strong>
              <Action
                sm
                run={async () => {
                  await copyValue("en", String(recv.supplier_instructions_en ?? ""));
                }}
              >
                {copiedKey === "en" ? "Copied English" : "Copy English"}
              </Action>
            </div>
            <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: 0 }}>{recv.supplier_instructions_en}</pre>
          </div>
        </div>
      </Panel>

      <Panel
        title="2. Service Groups, Short Codes & Existing Step-2 Materials"
        subtitle="Files uploaded during checkout are automatically available to the warehouse — you never need to re-upload them here."
      >
        <Table
          headers={["Short Code", "Group / Category", "Service", "Expected / Paid Base", "Existing Materials"]}
          rows={serviceGroups.map((g: Row) => [
            <strong className="code" key={g.id}>{g.group_short_code ?? "—"}</strong>,
            <div className="cell-stack" key={g.id + "-name"}>
              <span>{g.group_label}</span>
              <small className="muted">{g.catalog_name_en} / {g.catalog_name_zh}</small>
            </div>,
            <Tag key={g.id + "-svc"}>{String(g.service_type)}</Tag>,
            <span key={g.id + "-qty"}>
              {g.expected_inbound_qty} inbound / {g.purchased_base_inspection_qty} base
            </span>,
            <div className="cell-stack" key={g.id + "-mat"}>
              {Array.isArray(g.purchase_materials) && g.purchase_materials.length > 0
                ? g.purchase_materials.map((m: Row) => (
                    <span className="small" key={m.id}>
                      {m.original_filename ?? m.material_kind} ({m.confirmation_status ?? "uploaded"})
                    </span>
                  ))
                : <span className="small muted">None attached</span>}
            </div>,
          ])}
          empty="No service groups found on this order."
        />
      </Panel>

      <Panel
        title="3. Batch Delivery & Tracking Pending Preferences"
        subtitle="Tell the warehouse whether multiple cartons can enter standard inspection independently as they arrive."
      >
        <div className="form">
          <label className="row" style={{ gap: 8, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={allowPartial}
              onChange={(e) => setAllowPartial(e.target.checked)}
            />
            <span>Allow standard inspection to start independently for arrived cartons (partial batch delivery)</span>
          </label>
          <label>
            Batch delivery mode
            <select value={batchMode} onChange={(e) => setBatchMode(e.target.value as "independent_first" | "wait_for_all")}>
              <option value="independent_first">Inspect arrived cartons first (recommended for Standard QC)</option>
              <option value="wait_for_all">Wait for all declared cartons before starting</option>
            </select>
          </label>
          {data.preferences?.effective_group_rules?.compare_requires_all_samples_ready && (
            <p className="small muted" role="status">
              Note: Side-by-side Comparison groups always require all compared samples to arrive before final comparison starts.
            </p>
          )}
          <label className="row" style={{ gap: 8, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={trackingPending}
              onChange={(e) => setTrackingPending(e.target.checked)}
            />
            <span>Supplier hasn’t shipped / seller tracking number not available yet</span>
          </label>
          <label>
            Shipping &amp; Split-Delivery Note (Optional)
            <textarea
              rows={2}
              maxLength={1000}
              value={shippingNote}
              onChange={(e) => setShippingNote(e.target.value)}
              placeholder="e.g. Supplier ships in 2 cartons; please prioritize Batch A if Batch B delays."
            />
          </label>
          <Action
            primary
            run={async () => {
              await request(`/orders/${encodeURIComponent(orderId)}/send-items/preferences`, "POST", {
                allow_partial_batch_inspection: allowPartial,
                batch_delivery_mode: batchMode,
                tracking_pending_declared: trackingPending,
                customer_shipping_note: shippingNote.trim() || null,
              });
              setActionNotice("Saved Send Your Items delivery preferences.");
              reloadAll();
            }}
          >
            Save Delivery Preferences
          </Action>
        </div>
      </Panel>

      <Panel
        title="4. Seller Tracking & Service-Group Bindings"
        subtitle="Add one or multiple seller tracking numbers, link zero-order parcels arrived early, and adjust group bindings before physical receipt."
      >
        {parcels.length > 0 ? (
          <div style={{ marginBottom: 16 }}>
            <h3 style={{ fontSize: 15, marginBottom: 8 }}>Registered Order Parcels ({parcels.length})</h3>
            {parcels.map((p: Row) => {
              const isEditing = editingAdviceId === p.advice_id;
              const bindings: Row[] = Array.isArray(p.bindings) ? p.bindings : [];
              const firstBinding = bindings[0];
              const groupBoundIds = bindings
                .filter((b: Row) => Boolean(b.service_group_id))
                .map((b: Row) => String(b.service_group_id));
              return (
                <div key={p.advice_id} className="card" style={{ padding: 12, marginBottom: 8 }}>
                  <div className="row between flexwrap" style={{ gap: 8 }}>
                    <div className="actions">
                      <Link className="code" href={`/parcels/${p.advice_id}`}>
                        {p.tracking_norm}
                      </Link>
                      <Tag>{String(p.transport_state ?? "pending")}</Tag>
                      {p.package_state && <Tag tone="green">{String(p.package_state)}</Tag>}
                      {p.address_snapshot_is_historical && <Tag tone="yellow">Historical address snapshot</Tag>}
                      {!p.editable_bindings && <Tag tone="outline">Locked after receipt</Tag>}
                    </div>
                    {p.editable_bindings && (
                      <button
                        type="button"
                        className="button sm"
                        onClick={() => {
                          if (isEditing) {
                            setEditingAdviceId(null);
                            return;
                          }
                          setEditingAdviceId(String(p.advice_id));
                          setEditGroupIds(groupBoundIds);
                          setEditExpectedQty(
                            firstBinding?.expected_parcel_qty != null ? String(firstBinding.expected_parcel_qty) : "",
                          );
                          setEditSupplierAlias(firstBinding?.supplier_alias ?? "");
                          setEditPoRef(firstBinding?.po_ref ?? "");
                        }}
                      >
                        {isEditing ? "Cancel edit" : "Edit binding"}
                      </button>
                    )}
                  </div>
                  <div className="small muted" style={{ marginTop: 6 }}>
                    Bound groups:{" "}
                    {groupBoundIds.length > 0
                      ? bindings
                          .filter((b: Row) => Boolean(b.service_group_id))
                          .map((b: Row) => b.group_short_code ?? b.group_label)
                          .join(", ")
                      : "Order-level only"}
                    {firstBinding?.expected_parcel_qty != null ? ` · Expected qty: ${firstBinding.expected_parcel_qty}` : ""}
                    {firstBinding?.supplier_alias ? ` · Supplier: ${firstBinding.supplier_alias}` : ""}
                    {firstBinding?.po_ref ? ` · PO: ${firstBinding.po_ref}` : ""}
                  </div>
                  {isEditing && (
                    <div className="form" style={{ marginTop: 10 }}>
                      <div className="actions flexwrap">
                        {serviceGroups.map((g: Row) => (
                          <label key={g.id} className="row" style={{ gap: 4 }}>
                            <input
                              type="checkbox"
                              checked={editGroupIds.includes(String(g.id))}
                              onChange={() => setEditGroupIds((prev) => toggleId(prev, String(g.id)))}
                            />
                            <span className="small">{g.group_short_code} · {g.group_label}</span>
                          </label>
                        ))}
                      </div>
                      <div className="grid3">
                        <label>
                          Expected qty
                          <input
                            type="number"
                            min={1}
                            value={editExpectedQty}
                            onChange={(e) => setEditExpectedQty(e.target.value)}
                          />
                        </label>
                        <label>
                          Supplier alias
                          <input value={editSupplierAlias} onChange={(e) => setEditSupplierAlias(e.target.value)} />
                        </label>
                        <label>
                          PO reference
                          <input value={editPoRef} onChange={(e) => setEditPoRef(e.target.value)} />
                        </label>
                      </div>
                      <Action
                        primary
                        sm
                        run={async () => {
                          await request(
                            `/orders/${encodeURIComponent(orderId)}/parcels/${encodeURIComponent(String(p.advice_id))}/binding`,
                            "PATCH",
                            {
                              service_group_ids: editGroupIds,
                              expected_parcel_qty: editExpectedQty.trim() ? Number(editExpectedQty) : null,
                              supplier_alias: editSupplierAlias.trim() || null,
                              po_ref: editPoRef.trim() || null,
                            },
                          );
                          setEditingAdviceId(null);
                          setActionNotice(`Updated parcel ${p.tracking_norm} bindings.`);
                          reloadAll();
                        }}
                      >
                        Save Parcel Binding
                      </Action>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <Empty>No seller tracking numbers registered on this order yet.</Empty>
        )}

        {unlinkedParcels.length > 0 && (
          <div className="card" style={{ padding: 12, marginBottom: 16 }}>
            <h3 style={{ fontSize: 15, marginBottom: 6 }}>Link Existing Uncommissioned / Zero-Order Parcel ({unlinkedParcels.length})</h3>
            <div className="form">
              <label>
                Select arrived or pre-registered parcel
                <select value={linkAdviceId} onChange={(e) => setLinkAdviceId(e.target.value)}>
                  <option value="">Choose parcel…</option>
                  {unlinkedParcels.map((u: Row) => (
                    <option key={u.advice_id} value={u.advice_id}>
                      {u.tracking_norm} ({u.package_state ?? u.transport_state})
                      {u.received_quantity != null ? ` · ${u.received_quantity} pcs logged` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <div className="actions flexwrap">
                {serviceGroups.map((g: Row) => (
                  <label key={g.id} className="row" style={{ gap: 4 }}>
                    <input
                      type="checkbox"
                      checked={linkGroupIds.includes(String(g.id))}
                      onChange={() => setLinkGroupIds((prev) => toggleId(prev, String(g.id)))}
                    />
                    <span className="small">{g.group_short_code} · {g.group_label}</span>
                  </label>
                ))}
              </div>
              <div className="grid3">
                <label>
                  Expected qty
                  <input type="number" min={1} value={linkExpectedQty} onChange={(e) => setLinkExpectedQty(e.target.value)} />
                </label>
                <label>
                  Supplier alias
                  <input value={linkSupplierAlias} onChange={(e) => setLinkSupplierAlias(e.target.value)} />
                </label>
                <label>
                  PO reference
                  <input value={linkPoRef} onChange={(e) => setLinkPoRef(e.target.value)} />
                </label>
              </div>
              <Action
                primary
                disabled={!linkAdviceId}
                run={async () => {
                  await request(`/orders/${encodeURIComponent(orderId)}/parcels/link`, "POST", {
                    advice_id: linkAdviceId,
                    service_group_ids: linkGroupIds,
                    expected_parcel_qty: linkExpectedQty.trim() ? Number(linkExpectedQty) : null,
                    supplier_alias: linkSupplierAlias.trim() || null,
                    po_ref: linkPoRef.trim() || null,
                  });
                  setLinkAdviceId("");
                  setLinkExpectedQty("");
                  setLinkSupplierAlias("");
                  setLinkPoRef("");
                  setActionNotice("Linked existing parcel to this order.");
                  reloadAll();
                }}
              >
                Link Parcel to Order
              </Action>
            </div>
          </div>
        )}

        <div className="card" style={{ padding: 12 }}>
          <h3 style={{ fontSize: 15, marginBottom: 6 }}>Register Seller Tracking Number(s)</h3>
          <div className="form">
            {draftParcels.map((draft, idx) => (
              <div key={idx} className="card" style={{ padding: 10, marginBottom: 8 }}>
                <div className="row between" style={{ marginBottom: 6 }}>
                  <strong className="small">Parcel #{idx + 1}</strong>
                  {draftParcels.length > 1 && (
                    <button
                      type="button"
                      className="button sm"
                      onClick={() => setDraftParcels((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      Remove
                    </button>
                  )}
                </div>
                <div className="grid2">
                  <label>
                    Tracking number
                    <input
                      value={draft.tracking_no}
                      onChange={(e) =>
                        setDraftParcels((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, tracking_no: e.target.value } : row)),
                        )
                      }
                      placeholder="SF1234567890"
                    />
                  </label>
                  <label>
                    Carrier (Optional)
                    <select
                      value={draft.carrier_code}
                      onChange={(e) =>
                        setDraftParcels((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, carrier_code: e.target.value } : row)),
                        )
                      }
                    >
                      <option value="">Auto-detect</option>
                      {carrierChoices.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="grid3">
                  <label>
                    Expected qty (Optional)
                    <input
                      type="number"
                      min={1}
                      value={draft.expected_parcel_qty}
                      onChange={(e) =>
                        setDraftParcels((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, expected_parcel_qty: e.target.value } : row)),
                        )
                      }
                    />
                  </label>
                  <label>
                    Supplier alias (Optional)
                    <input
                      value={draft.supplier_alias}
                      onChange={(e) =>
                        setDraftParcels((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, supplier_alias: e.target.value } : row)),
                        )
                      }
                    />
                  </label>
                  <label>
                    PO ref (Optional)
                    <input
                      value={draft.po_ref}
                      onChange={(e) =>
                        setDraftParcels((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, po_ref: e.target.value } : row)),
                        )
                      }
                    />
                  </label>
                </div>
                {serviceGroups.length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    <span className="small muted">Bind Service Group(s):</span>
                    <div className="actions flexwrap" style={{ marginTop: 4 }}>
                      {serviceGroups.map((g: Row) => (
                        <label key={g.id} className="row" style={{ gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={draft.service_group_ids.includes(String(g.id))}
                            onChange={() =>
                              setDraftParcels((prev) =>
                                prev.map((row, i) =>
                                  i === idx ? { ...row, service_group_ids: toggleId(row.service_group_ids, String(g.id)) } : row,
                                ),
                              )
                            }
                          />
                          <span className="small">{g.group_short_code} · {g.group_label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                {purchaseMaterials.length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    <span className="small muted">Reuse Existing Step-2 Material(s):</span>
                    <div className="actions flexwrap" style={{ marginTop: 4 }}>
                      {purchaseMaterials.map((m: Row) => (
                        <label key={m.id} className="row" style={{ gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={draft.purchase_material_ids.includes(String(m.id))}
                            onChange={() =>
                              setDraftParcels((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? { ...row, purchase_material_ids: toggleId(row.purchase_material_ids, String(m.id)) }
                                    : row,
                                ),
                              )
                            }
                          />
                          <span className="small">{m.original_filename ?? m.material_kind}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
            <div className="actions">
              <button
                type="button"
                className="button sm"
                onClick={() =>
                  setDraftParcels((prev) => [
                    ...prev,
                    makeDraftParcel(serviceGroups[0]?.id ? [String(serviceGroups[0].id)] : []),
                  ])
                }
              >
                + Add another tracking number
              </button>
              <Action
                primary
                disabled={draftParcels.every((d) => !d.tracking_no.trim())}
                run={async () => {
                  const payload = draftParcels
                    .filter((d) => d.tracking_no.trim().length > 0)
                    .map((d) => ({
                      tracking_no: d.tracking_no.trim(),
                      ...(d.carrier_code ? { carrier_code: d.carrier_code } : {}),
                      ...(d.service_group_ids.length ? { service_group_ids: d.service_group_ids } : {}),
                      ...(d.expected_parcel_qty.trim() ? { expected_parcel_qty: Number(d.expected_parcel_qty) } : {}),
                      ...(d.supplier_alias.trim() ? { supplier_alias: d.supplier_alias.trim() } : {}),
                      ...(d.po_ref.trim() ? { po_ref: d.po_ref.trim() } : {}),
                      ...(d.purchase_material_ids.length ? { purchase_material_ids: d.purchase_material_ids } : {}),
                      ...(d.customer_note.trim() ? { customer_note: d.customer_note.trim() } : {}),
                    }));
                  await request(`/orders/${encodeURIComponent(orderId)}/parcels`, "POST", { parcels: payload });
                  setDraftParcels([makeDraftParcel(serviceGroups[0]?.id ? [String(serviceGroups[0].id)] : [])]);
                  setActionNotice(`Registered ${payload.length} seller tracking number(s).`);
                  reloadAll();
                }}
              >
                Save Tracking Number(s)
              </Action>
            </div>
          </div>
        </div>
      </Panel>

      {pendingAttributions.length > 0 && (
        <Panel
          title={`5. Pending Same-Category Photo Attribution Requests (${pendingAttributions.length})`}
          subtitle="Warehouse took open-box photos so you can confirm which same-category order(s) own these units."
          badge={<Tag tone="red">Action required</Tag>}
        >
          {pendingAttributions.map((req: Row) => {
            const reqId = String(req.id);
            const candidates: Row[] = Array.isArray(req.candidate_targets) ? req.candidate_targets : [];
            const photoIds: string[] = Array.isArray(req.photo_media_ids) ? req.photo_media_ids : [];
            const splitMap = attrSplitQtys[reqId] ?? {};
            return (
              <div key={reqId} className="card" style={{ padding: 12, marginBottom: 10 }}>
                <div className="row between flexwrap" style={{ marginBottom: 6 }}>
                  <strong>
                    Parcel {req.tracking_norm ?? req.package_code ?? req.package_id} · Observed {req.observed_qty} pcs
                  </strong>
                  <Tag tone="yellow">{String(req.status)}</Tag>
                </div>
                <p className="small">{req.observed_summary}</p>
                {photoIds.length > 0 && (
                  <div className="actions flexwrap" style={{ marginBottom: 10 }}>
                    {photoIds.map((mid, idx) => (
                      <a key={mid} href={`/api/v1/media/${mid}`} target="_blank" rel="noreferrer">
                        <img className="thumb" src={`/api/v1/media/${mid}`} alt={`Warehouse attribution photo ${idx + 1}`} />
                      </a>
                    ))}
                  </div>
                )}
                <div className="form">
                  {candidates.map((cand: Row) => {
                    const key = `${cand.order_id}:${cand.service_group_id ?? ""}`;
                    return (
                      <label key={key}>
                        Qty for order {cand.order_public_no ?? cand.order_id}
                        {cand.group_short_code ? ` (${cand.group_short_code})` : ""}
                        <input
                          type="number"
                          min={0}
                          max={Number(req.observed_qty ?? 1000)}
                          value={splitMap[key] ?? String(candidates.length === 1 ? req.observed_qty : 0)}
                          onChange={(e) =>
                            setAttrSplitQtys((prev) => ({
                              ...prev,
                              [reqId]: { ...(prev[reqId] ?? {}), [key]: e.target.value },
                            }))
                          }
                        />
                      </label>
                    );
                  })}
                  <label>
                    Note / Reason (Required for Uncommissioned Hold or Pre-Report Exit)
                    <input
                      value={attrReason[reqId] ?? ""}
                      onChange={(e) => setAttrReason((prev) => ({ ...prev, [reqId]: e.target.value }))}
                      placeholder="Confirm split or provide exit/hold note…"
                    />
                  </label>
                  <div className="actions flexwrap">
                    <Action
                      primary
                      sm
                      run={async () => {
                        const targets = candidates
                          .map((cand: Row) => {
                            const key = `${cand.order_id}:${cand.service_group_id ?? ""}`;
                            const rawVal = splitMap[key] ?? String(candidates.length === 1 ? req.observed_qty : 0);
                            return {
                              order_id: String(cand.order_id),
                              ...(cand.service_group_id ? { service_group_id: String(cand.service_group_id) } : {}),
                              allocated_qty: Number(rawVal),
                            };
                          })
                          .filter((t) => t.allocated_qty > 0);
                        await request(`/me/parcel-attribution-requests/${encodeURIComponent(reqId)}/resolve`, "POST", {
                          action: "assign_targets",
                          targets,
                          ...(attrReason[reqId]?.trim() ? { note: attrReason[reqId].trim() } : {}),
                        });
                        setActionNotice("Confirmed warehouse photo attribution.");
                        reloadAll();
                      }}
                    >
                      Confirm Order Attribution
                    </Action>
                    <Action
                      sm
                      run={async () => {
                        await request(`/me/parcel-attribution-requests/${encodeURIComponent(reqId)}/resolve`, "POST", {
                          action: "hold_as_uncommissioned",
                          reason: attrReason[reqId]?.trim() || "Hold as uncommissioned inventory",
                        });
                        setActionNotice("Marked parcel as uncommissioned inventory.");
                        reloadAll();
                      }}
                    >
                      Hold as Uncommissioned
                    </Action>
                    <Action
                      sm
                      run={async () => {
                        await request(`/me/parcel-attribution-requests/${encodeURIComponent(reqId)}/resolve`, "POST", {
                          action: "request_pre_report_exit",
                          order_id: orderId,
                          exit_reason: "wrong_item",
                          exit_action: "hold_uncommissioned",
                          note: attrReason[reqId]?.trim() || "Wrong or unmatched shipment awaiting pre-report disposition",
                        });
                        setActionNotice("Submitted pre-report exit request.");
                        reloadAll();
                      }}
                    >
                      Request Uncommissioned Exit
                    </Action>
                  </div>
                </div>
              </div>
            );
          })}
        </Panel>
      )}

      <Panel
        title="6. Claim Missing Parcel & Controlled Pre-Report Exit"
        subtitle="If your parcel arrived without an order link or you need controlled pre-report exit, submit a secure verification or exit request."
      >
        <div className="grid2" style={{ gap: 12 }}>
          <div className="card" style={{ padding: 12 }}>
            <h3 style={{ fontSize: 15, marginBottom: 6 }}>Self-Claim an Unclaimed Parcel</h3>
            <div className="form">
              <label>
                Seller tracking number
                <input value={claimTracking} onChange={(e) => setClaimTracking(e.target.value)} placeholder="Tracking #" />
              </label>
              <label>
                Carrier
                <select value={claimCarrier} onChange={(e) => setClaimCarrier(e.target.value)}>
                  <option value="">Choose carrier…</option>
                  {carrierChoices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              {purchaseMaterials.length > 0 && (
                <label>
                  Existing purchase proof document (Optional if uploading photo)
                  <select value={claimMaterialId} onChange={(e) => setClaimMaterialId(e.target.value)}>
                    <option value="">Upload a photo below…</option>
                    {purchaseMaterials.map((m: Row) => (
                      <option key={m.id} value={m.id}>
                        {m.original_filename ?? m.material_kind}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!claimMaterialId && (
                <label>
                  Shipment screenshot / purchase proof photo
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/heic"
                    onChange={(e) => setClaimPhotoFile(e.target.files?.[0] ?? null)}
                  />
                </label>
              )}
              <label>
                Ownership proof note (Optional)
                <input value={claimNote} onChange={(e) => setClaimNote(e.target.value)} placeholder="e.g. Seller order #, carton contents…" />
              </label>
              <Action
                primary
                sm
                disabled={!claimTracking.trim() || !claimCarrier || (!claimMaterialId && !claimPhotoFile)}
                run={async () => {
                  if (claimPhotoFile && !claimMaterialId) {
                    const fd = new FormData();
                    fd.set("tracking_no", claimTracking.trim());
                    fd.set("carrier_code", claimCarrier);
                    if (claimNote.trim()) fd.set("note", claimNote.trim());
                    fd.set("photo", claimPhotoFile);
                    await request("/me/parcels/claim", "POST", fd);
                  } else {
                    await request("/me/parcels/claim", "POST", {
                      tracking_no: claimTracking.trim(),
                      carrier_code: claimCarrier,
                      ...(claimMaterialId ? { purchase_material_id: claimMaterialId } : {}),
                      ...(claimNote.trim() ? { note: claimNote.trim() } : {}),
                    });
                  }
                  setClaimTracking("");
                  setClaimMaterialId("");
                  setClaimPhotoFile(null);
                  setClaimNote("");
                  setActionNotice("Submitted parcel claim to warehouse review.");
                  reloadAll();
                }}
              >
                Submit Parcel Claim
              </Action>
            </div>
          </div>

          <div className="card" style={{ padding: 12 }}>
            <h3 style={{ fontSize: 15, marginBottom: 6 }}>Controlled Pre-Report Exit Request</h3>
            <div className="form">
              <label>
                Exit action
                <select
                  value={exitAction}
                  onChange={(e) =>
                    setExitAction(e.target.value as "return_to_seller" | "forward_domestic" | "hold_uncommissioned")
                  }
                >
                  <option value="forward_domestic">Domestic forward without QC report</option>
                  <option value="return_to_seller">Return to seller before QC report</option>
                  <option value="hold_uncommissioned">Hold as uncommissioned inventory</option>
                </select>
              </label>
              <label>
                Exit reason
                <select
                  value={exitReason}
                  onChange={(e) =>
                    setExitReason(
                      e.target.value as
                        | "wrong_item"
                        | "cancelled_before_inspection"
                        | "uncommissioned_extra"
                        | "seller_return_deadline"
                        | "cannot_inspect",
                    )
                  }
                >
                  <option value="wrong_item">Wrong item sent by seller</option>
                  <option value="cancelled_before_inspection">Order cancelled before inspection</option>
                  <option value="uncommissioned_extra">Uncommissioned extra items</option>
                  <option value="seller_return_deadline">Urgent seller return deadline</option>
                  <option value="cannot_inspect">Cannot proceed with inspection</option>
                </select>
              </label>
              {parcels.length > 0 && (
                <label>
                  Related parcel (Optional)
                  <select value={exitAdviceId} onChange={(e) => setExitAdviceId(e.target.value)}>
                    <option value="">All / Order level</option>
                    {parcels.map((p: Row) => (
                      <option key={p.advice_id} value={p.advice_id}>
                        {p.tracking_norm}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {exitAction !== "hold_uncommissioned" && (
                <>
                  <div className="grid2">
                    <label>
                      Destination recipient
                      <input value={exitRecipient} onChange={(e) => setExitRecipient(e.target.value)} />
                    </label>
                    <label>
                      Destination phone
                      <input value={exitPhone} onChange={(e) => setExitPhone(e.target.value)} />
                    </label>
                  </div>
                  <label>
                    Destination address
                    <input value={exitAddress} onChange={(e) => setExitAddress(e.target.value)} />
                  </label>
                </>
              )}
              <label>
                Customer explanation note
                <input
                  value={exitCustomerNote}
                  onChange={(e) => setExitCustomerNote(e.target.value)}
                  placeholder="e.g. Supplier shipped wrong color; forward to alternate bay…"
                />
              </label>
              <Action
                sm
                disabled={
                  exitCustomerNote.trim().length < 2 ||
                  (exitAction !== "hold_uncommissioned" &&
                    (!exitRecipient.trim() || !exitPhone.trim() || !exitAddress.trim()))
                }
                run={async () => {
                  const chosen = parcels.find((p: Row) => String(p.advice_id) === exitAdviceId);
                  await request(`/orders/${encodeURIComponent(orderId)}/send-items/exit-request`, "POST", {
                    reason: exitReason,
                    exit_action: exitAction,
                    customer_note: exitCustomerNote.trim(),
                    ...(exitAdviceId ? { advice_id: exitAdviceId } : {}),
                    ...(chosen?.package_id ? { package_id: String(chosen.package_id) } : {}),
                    ...(exitAction !== "hold_uncommissioned"
                      ? {
                          destination: {
                            recipient: exitRecipient.trim(),
                            phone: exitPhone.trim(),
                            address: exitAddress.trim(),
                          },
                        }
                      : {}),
                  });
                  setExitCustomerNote("");
                  setActionNotice("Submitted controlled pre-report exit request.");
                  reloadAll();
                }}
              >
                Request Pre-Report Exit
              </Action>
            </div>
            {exitRequests.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <strong className="small">Submitted Exit Requests</strong>
                {exitRequests.map((er: Row) => (
                  <div key={er.id} className="small muted" style={{ marginTop: 4 }}>
                    <Tag tone={er.status === "approved_for_exit" || er.status === "completed" ? "green" : er.status === "rejected" ? "red" : "yellow"}>
                      {String(er.status)}
                    </Tag>{" "}
                    {String(er.exit_action)} · {er.reason}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Panel>
    </>
  );
}
