"use client";

import Link from "next/link";
import { useLocale } from "./locale-context";
import { useEffect, useRef, useState } from "react";
import { Action, Empty, ErrorBlock, Panel, request, RequestError, Table, Tag, useLoad, useWorkspaceStamp, type Row } from "./ui";

type BatchChoice = "independent_first" | "wait_for_all";

// A successful preference POST can be an old idempotency receipt. Only the
// current order's GET can supply the choice shown or the revision to confirm.
export function verifiedBatchPreference(data: Row | undefined, orderId: string) {
  const prefs = data?.preferences;
  if (data?.unlocked !== true || data.order?.id !== orderId || !prefs ||
      !Number.isSafeInteger(prefs.batch_choice_revision) || prefs.batch_choice_revision < 0 ||
      typeof prefs.batch_choice_editable !== "boolean") return null;
  const choice: BatchChoice | null = prefs.batch_choice;
  if (choice !== null && ((choice !== "independent_first" && choice !== "wait_for_all") ||
      !prefs.batch_choice_revision || !Number.isFinite(Date.parse(prefs.batch_choice_at)))) return null;
  return {
    choice,
    revision: prefs.batch_choice_revision as number,
    editable: prefs.batch_choice_editable,
    restricted: prefs.batch_delivery_mode === "wait_for_all" || prefs.allow_partial_batch_inspection === false,
  };
}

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

const SEND_ITEMS_STATUS: Record<string, [string, string]> = {
  paid_awaiting_inbound: ["已付款，待收货", "Paid, awaiting arrival"],
  partially_received: ["部分到仓", "Partially received"],
  action_required: ["需要处理", "Action required"],
  in_inspection: ["检测流程中", "In inspection"],
  partial_report_ready: ["部分报告可查看", "Partial report ready"],
  report_ready: ["报告已发布", "Report published"],
  closed: ["已结单", "Closed"],
};

const SERVICE_NAMES: Record<string, [string, string]> = {
  inspection: ["标准质检", "Standard inspection"],
  compare: ["横向比较", "Sample comparison"],
  reference_match: ["确认样匹配", "Golden sample match"],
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
    case "partial_report_ready":
      return "green";
    case "action_required":
      return "red";
    case "paid_awaiting_inbound":
    case "partially_received":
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
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (chinese: string, english: string) => zh ? chinese : english;
  const stamp = useWorkspaceStamp();
  const ctx = useLoad("/orders/" + encodeURIComponent(orderId) + "/send-items");
  const carriers = useLoad("/carriers");

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Batch delivery preferences state
  const [batchDraft, setBatchDraft] = useState<{ orderId: string; choice: BatchChoice; revision: number } | null>(null);
  const batchAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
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
    batchAttempt.current = null;
  }, [orderId]);

  useEffect(() => {
    setBatchDraft(null);
    if (!data?.unlocked || !data?.preferences) return;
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
  }, [orderId, data?.unlocked, data?.preferences, serviceGroups.length]);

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
      <Panel title={copy("寄送样品", "Send Your Items")}>
        <ErrorBlock error={ctx.error} />
        <button type="button" className="button sm" onClick={ctx.reload}>
          {copy("重新载入寄样页面", "Retry Send Your Items")}
        </button>
      </Panel>
    );
  }

  if (!data) {
    return (
      <Panel title={copy("寄送样品", "Send Your Items")}>
        <p role="status">{copy("正在载入寄样和包裹说明…", "Loading post-payment shipping & parcel instructions…")}</p>
      </Panel>
    );
  }

  if (!data.unlocked) {
    const genAddr = data.general_receiving?.warehouse_address;
    const genCode = data.general_receiving?.receiving_code;
    return (
      <>
        <Panel
          title={copy("寄送样品（待付款）", "Step 4 · Send Your Items (Payment Required)")}
          subtitle={copy("付款确认后可查看此委托的寄样说明和分组识别码。", "Order-specific shipping instructions and service-group short codes unlock automatically after payment confirmation.")}
          badge={<Tag tone="gray">{copy("待付款", "Awaiting payment")}</Tag>}
        >
          <p className="notice" role="status">
            {copy("请完成此订单付款", "Complete payment for order")} <strong className="code">{orderPublicNo}</strong>
            {copy("后查看寄样说明。", "to view its shipping instructions.")}
          </p>
          <div className="actions">
            <Link className="button primary" href={data.payment_page_path ?? `/orders/${orderPublicNo}/payment`}>
              {copy("前往付款", "Complete payment →")}
            </Link>
            <Link className="button" href={`/orders/${orderPublicNo}`}>
              {copy("订单概况", "Order Overview")}
            </Link>
          </div>
        </Panel>
        {(genCode || genAddr) && (
          <Panel
            title={copy("账户收件码", "General Account Receiving Code")}
            subtitle={copy("可查看永久收件码。委托分组识别码在付款确认后开放。", "Your permanent receiving code can still be viewed here; do not assign order-specific group short codes before payment.")}
          >
            <div className="receiving-code">
              <span className="small muted">{copy("永久收件码", "Permanent Personal Receiving Code")}</span>
              <strong className="code">{genCode ?? "—"}</strong>
            </div>
            {genAddr && (
              <dl className="def" style={{ marginTop: 10 }}>
                <dt>{copy("默认仓库地址", "Default Warehouse Address")}</dt>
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
        label: c.labels?.[locale] ?? c.labels?.[zh ? "zh" : "en"] ?? (zh ? c.name_zh : c.name_en) ?? c.code,
      }))
    : [];
  const batch = ctx.refreshing ? null : verifiedBatchPreference(data, orderId);
  const savedChoice = batch?.choice ?? null;
  const pendingChoice = batch?.editable && batchDraft?.orderId === orderId && batchDraft.revision === batch.revision
    ? batchDraft.choice : null;
  const recv = data.receiving ?? {};
  const currentAddr = recv.current_default_address;
  const videoPaused = recv.video_route_unavailable === true;
  const shippingPause = copy("请暂停寄样，联系客户支持核对已购买视频服务的收件仓。请勿改寄其他仓。",
    "Pause shipment. Ask support to verify the receiving warehouse for your purchased video service. Do not ship to another warehouse.");
  const frozenAddr = recv.order_frozen_snapshot;
  const orderStatus = SEND_ITEMS_STATUS[data.order?.send_items_status] ?? ["状态待确认", "Status unconfirmed"];
  const reportsAvailable = ["partial_report_ready", "report_ready"].includes(data.order?.send_items_status);

  return (
    <>
      {actionNotice && (
        <p className="notice" role="status" style={{ marginBottom: 12 }}>
          {actionNotice}
        </p>
      )}

      <Panel
        title={copy("寄送样品", "Send your items")}
        subtitle={videoPaused ? shippingPause : reportsAvailable ? copy("可以查看此委托已发布的报告。", "View the published reports for this inspection.")
          : copy("将收件地址发给卖家，运单可稍后补充。", "Send the receiving address to your supplier. You can add tracking later.")}
        badge={<Tag tone={sendItemsStatusTone(data.order?.send_items_status)}>{copy(...orderStatus)}</Tag>}
      >
        <div className="metric-strip">
          <div className="metric">
            <span>{copy("付款时间", "Paid at")}</span>
            <strong style={{ fontSize: "1rem" }}>{data.order?.paid_at ? stamp(data.order.paid_at) : copy("已确认", "Confirmed")}</strong>
          </div>
          <div className="metric">
            <span>{copy("委托分组", "Service groups")}</span>
            <strong>{serviceGroups.length}</strong>
          </div>
          <div className="metric">
            <span>{copy("已关联包裹", "Linked parcels")}</span>
            <strong>{parcels.length}</strong>
          </div>
          <div className="metric">
            <span>{copy("待确认归属", "Pending attribution")}</span>
            <strong>{pendingAttributions.length}</strong>
          </div>
        </div>
        {reportsAvailable && <Link className="button" href={`/reports?reference=${encodeURIComponent(orderPublicNo)}`}>
          {copy("查看已发布报告", "View published reports")}
        </Link>}
      </Panel>

      <Panel
        title={copy("仓库地址与寄样说明", "1. Chinese Warehouse Address & Supplier Copy Templates")}
        subtitle={videoPaused ? shippingPause : copy("把包含永久收件码的中文地址发给卖家即可寄样。", "Suppliers only need your Chinese shipping address with your permanent receiving code. No special QC label or SKU barcoding is required.")}
        badge={!currentAddr ? <Tag tone="yellow">{copy("收件地址待确认", "Address pending")}</Tag> : recv.address_rotated ? <Tag tone="yellow">{copy("仓库地址已更新", "Address rotated")}</Tag> : <Tag tone="green">{copy("当前收件地址", "Active address")}</Tag>}
      >
        {!videoPaused && <div className="receiving-code" style={{ marginBottom: 10 }}>
          <span className="small muted">{copy("永久收件码", "Permanent Receiving Code")}</span>
          <strong className="code">{recv.receiving_code}</strong>
          <Action
            sm
            run={async () => {
              await copyValue("code", String(recv.receiving_code ?? ""));
            }}
          >
            {copiedKey === "code" ? copy("已复制", "Copied Code") : copy("复制收件码", "Copy Receiving Code")}
          </Action>
        </div>}

        {recv.address_rotated && (
          <div className="notice warning" role="status" style={{ marginBottom: 12 }}>
            <strong>{copy("仓库地址已更新", "Warehouse address updated")}</strong> {copy("在途包裹沿用原收件地址。新发包裹请使用当前地址。", "In-transit parcels keep their original address. Use the current address for new shipments.")}
          </div>
        )}

        {currentAddr && (
          <dl className="def" style={{ marginBottom: 12 }}>
            <dt>{copy("当前收件地址（新发包裹）", "Current Default Warehouse Address (New Shipments)")}</dt>
            <dd>
              {currentAddr.recipient} · {currentAddr.phone} · {currentAddr.address_zh}@{recv.receiving_code}@【QCW质检仓·勿删】
            </dd>
          </dl>
        )}

        {!videoPaused && frozenAddr?.address_zh && (
          <dl className="def" style={{ marginBottom: 12 }}>
            <dt>{copy("付款时的收件地址", "Address at payment")} {(frozenAddr.snapshot_at ?? frozenAddr.captured_at) && stamp(frozenAddr.snapshot_at ?? frozenAddr.captured_at)}</dt>
            <dd className="small muted">
              {frozenAddr.recipient} · {frozenAddr.phone} · {frozenAddr.address_zh}@{recv.receiving_code}
            </dd>
          </dl>
        )}

        {!videoPaused && <div className="fields" style={{ gap: 12 }}>
          <div className="card" style={{ padding: 12 }}>
            <div className="row between" style={{ marginBottom: 6 }}>
              <strong className="small">{copy("中文寄样说明", "Chinese Supplier Message (1688 / Taobao / WeChat)")}</strong>
              <Action
                sm
                primary
                run={async () => {
                  await copyValue("zh", String(recv.supplier_instructions_zh ?? ""));
                }}
              >
                {copiedKey === "zh" ? copy("已复制", "Copied Chinese") : copy("复制中文说明", "Copy Chinese")}
              </Action>
            </div>
            <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: 0 }}>{recv.supplier_instructions_zh}</pre>
          </div>
          <div className="card" style={{ padding: 12 }}>
            <div className="row between" style={{ marginBottom: 6 }}>
              <strong className="small">{copy("英文寄样说明", "English Supplier Instruction")}</strong>
              <Action
                sm
                run={async () => {
                  await copyValue("en", String(recv.supplier_instructions_en ?? ""));
                }}
              >
                {copiedKey === "en" ? copy("已复制", "Copied English") : copy("复制英文说明", "Copy English")}
              </Action>
            </div>
            <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: 0 }}>{recv.supplier_instructions_en}</pre>
          </div>
        </div>}
      </Panel>

      <Panel
        title={copy("委托分组与已有资料", "2. Service Groups, Short Codes & Existing Step-2 Materials")}
        subtitle={copy("下单时上传的资料已随委托送交仓库。", "Files uploaded during checkout are automatically available to the warehouse — you never need to re-upload them here.")}
      >
        <Table
          headers={zh ? ["分组识别码", "分组与商品", "服务", "预计到仓 / 已付款检测", "已有资料"] : ["Group code", "Group and product", "Service", "Expected / paid units", "Existing materials"]}
          rows={serviceGroups.map((g: Row) => [
            <strong className="code" key={g.id}>{g.group_short_code ?? "—"}</strong>,
            <div className="cell-stack" key={g.id + "-name"}>
              <span>{g.group_label}</span>
              <small className="muted">{zh ? g.catalog_name_zh : g.catalog_name_en}</small>
              {Array.isArray(g.variants) && g.variants.map((variant: Row) => (
                <small className="muted" key={variant.id}>
                  {[variant.sku_code, variant.color_declared, variant.size_label, variant.supplier_alias, variant.purchase_order_ref]
                    .filter(Boolean).join(" · ")}
                  {" · "}{copy(`${variant.quantity} 件拟检`, `${variant.quantity} to inspect`)}
                </small>
              ))}
            </div>,
            <Tag key={g.id + "-svc"}>{copy(...(SERVICE_NAMES[g.service_type] ?? ["服务待确认", "Service unconfirmed"]))}</Tag>,
            <span key={g.id + "-qty"}>
              {copy(`到仓 ${g.expected_inbound_qty} / 检测 ${g.purchased_base_inspection_qty}`, `${g.expected_inbound_qty} inbound / ${g.purchased_base_inspection_qty} inspected`)}
            </span>,
            <div className="cell-stack" key={g.id + "-mat"}>
              {Array.isArray(g.purchase_materials) && g.purchase_materials.length > 0
                ? g.purchase_materials.map((m: Row) => (
                    <span className="small" key={m.id}>
                      {m.original_filename ?? m.material_kind} ({m.confirmation_status ?? "uploaded"})
                    </span>
                  ))
                : <span className="small muted">{copy("暂无资料", "None attached")}</span>}
            </div>,
          ])}
          empty={copy("此委托暂无分组。", "No service groups found on this order.")}
        />
      </Panel>

      <Panel
        title={copy("分批检测与运单", "3. Batch Delivery & Tracking Pending Preferences")}
        subtitle={copy("已确认的报价条款与检测条件仍适用。此选择不改变已签交期、交付承诺或已开检批次。", "Your accepted quote and inspection requirements still apply. This choice does not change agreed timelines, delivery commitments or batches already started.")}
      >
        <div className="form">
          <p className="small" role="status">
            {ctx.refreshing ? copy("正在核对当前分批选择…", "Checking the current batch choice…")
              : !batch ? copy("未能核对分批选择，请重新载入。", "Batch choice unavailable. Reload to check it.")
              : !batch.editable ? copy("订单已结束，分批选择仅供回看。", "This order has ended. Any previous batch choice is read-only.")
              : savedChoice === "independent_first"
                ? copy("已保存：允许符合条件的标准质检批次先检。", "Saved: eligible standard inspection batches may start separately.")
              : savedChoice === "wait_for_all"
                ? copy("已保存：等齐后统一安排。", "Saved: wait for all items.")
              : batch.restricted
                ? copy("目前不允许分批先检，尚未记录新的明确选择。", "Separate inspection is disabled. No new choice has been confirmed.")
                : copy("尚无明确选择，未授权分批先检。仍可单独保存运单和备注。", "No choice recorded. Separate inspection is not authorized. You can still save tracking details and notes.")}
            {savedChoice && " · " + stamp(data.preferences.batch_choice_at)}
          </p>
          <label>
            {copy("分批检测安排", "Batch delivery mode")}
            <select
              disabled={!batch?.editable}
              value={pendingChoice ?? savedChoice ?? ""}
              onChange={(e) => {
                const choice = e.target.value;
                setBatchDraft(batch?.editable && (choice === "independent_first" || choice === "wait_for_all")
                  ? { orderId, choice, revision: batch.revision } : null);
              }}
            >
              {!savedChoice && <option value="">{copy("暂不选择", "Choose later")}</option>}
              <option value="independent_first">{copy("允许已到仓且符合条件的标准质检批次先检", "Allow eligible standard inspection batches to start as they arrive")}</option>
              <option value="wait_for_all">{copy("等全部到仓后统一安排", "Wait for all items to arrive")}</option>
            </select>
          </label>
          {pendingChoice && pendingChoice !== savedChoice && (
            <p className="small muted" role="status">{copy("新选择尚未保存。", "Your new choice has not been saved yet.")}</p>
          )}
          {data.preferences?.effective_group_rules?.compare_requires_all_samples_ready && (
            <p className="small muted" role="status">
              {copy("横向比较需要等同组样品全部到齐。", "Note: Side-by-side Comparison groups always require all compared samples to arrive before final comparison starts.")}
            </p>
          )}
          {data.preferences?.effective_group_rules?.reference_match_requires_valid_benchmark && (
            <p className="small muted">{copy("确认样匹配须等有效确认样可用。", "Golden sample matching requires an available, valid reference sample.")}</p>
          )}
          <label className="row" style={{ gap: 8, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={trackingPending}
              onChange={(e) => setTrackingPending(e.target.checked)}
            />
            <span>{copy("卖家尚未发货，或暂未提供运单号", "Supplier hasn’t shipped / seller tracking number not available yet")}</span>
          </label>
          <label>
            {copy("寄样和分批说明（选填）", "Shipping & Split-Delivery Note (Optional)")}
            <textarea
              rows={2}
              maxLength={1000}
              value={shippingNote}
              onChange={(e) => setShippingNote(e.target.value)}
              placeholder={copy("例如：卖家分两箱寄出。备注不替代上方的分批选择。", "e.g. The seller shipped two cartons. A note does not replace your batch choice above.")}
            />
          </label>
          <Action
            primary
            disabled={ctx.refreshing || data.order?.id !== orderId}
            run={async () => {
              const requested = pendingChoice !== savedChoice ? pendingChoice : null;
              const payload = {
                ...(requested && batchDraft ? {
                  confirm_batch_choice: true,
                  expected_batch_choice_revision: batchDraft.revision,
                  allow_partial_batch_inspection: requested === "independent_first",
                  batch_delivery_mode: requested,
                } : {}),
                tracking_pending_declared: trackingPending,
                customer_shipping_note: shippingNote.trim() || null,
              };
              const fingerprint = JSON.stringify([orderId, payload]);
              if (batchAttempt.current?.fingerprint !== fingerprint) {
                batchAttempt.current = { fingerprint, key: crypto.randomUUID() };
              }
              const attempt = batchAttempt.current;
              let conflict = false;
              try {
                await request(`/orders/${encodeURIComponent(orderId)}/send-items/preferences`, "POST", payload, attempt.key);
              } catch (error) {
                if (batchAttempt.current !== attempt) return;
                if (!(error instanceof RequestError) || error.status !== 409) {
                  if (error instanceof RequestError && error.status && error.status < 500) batchAttempt.current = null;
                  throw error;
                }
                conflict = true;
              }
              if (batchAttempt.current !== attempt) return;
              batchAttempt.current = null;
              setBatchDraft(null);
              setActionNotice(conflict
                ? copy("未保存，订单或分批安排已更新。请核对最新状态后重新选择。", "Not saved. The order or batch choice changed. Review the current status and choose again.")
                : copy("已收到保存回执，请以下方重新核对的分批选择为准。", "Save acknowledged. Check the refreshed batch choice below."));
              reloadAll();
            }}
          >
            {pendingChoice && pendingChoice !== savedChoice
              ? copy("确认分批选择并保存寄样安排", "Confirm Batch Choice & Save Preferences")
              : copy("保存寄样安排", "Save Delivery Preferences")}
          </Action>
        </div>
      </Panel>

      <Panel
        title={copy("卖家运单与委托关联", "4. Seller Tracking & Service-Group Bindings")}
        subtitle={copy("登记卖家运单，为先到仓的包裹关联委托，仓库实收前可调整关联。", "Add one or multiple seller tracking numbers, link zero-order parcels arrived early, and adjust group bindings before physical receipt.")}
      >
        {parcels.length > 0 ? (
          <div style={{ marginBottom: 16 }}>
            <h3 style={{ fontSize: 15, marginBottom: 8 }}>{copy("已登记包裹", "Registered parcels")} ({parcels.length})</h3>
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
                      {p.address_snapshot_is_historical && <Tag tone="yellow">{copy("历史收件地址", "Historical address snapshot")}</Tag>}
                      {!p.editable_bindings && <Tag tone="outline">{copy("实收后已锁定", "Locked after receipt")}</Tag>}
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
                        {isEditing ? copy("取消编辑", "Cancel edit") : copy("编辑关联", "Edit binding")}
                      </button>
                    )}
                  </div>
                  <div className="small muted" style={{ marginTop: 6 }}>
                    {copy("关联分组", "Bound groups")}{" "}
                    {groupBoundIds.length > 0
                      ? bindings
                          .filter((b: Row) => Boolean(b.service_group_id))
                          .map((b: Row) => b.group_short_code ?? b.group_label)
                          .join(", ")
                      : copy("关联此委托", "Order-level only")}
                    {firstBinding?.expected_parcel_qty != null && <> · {copy("预计到仓", "Expected quantity")} {firstBinding.expected_parcel_qty}</>}
                    {firstBinding?.supplier_alias && <> · {copy("供应商", "Supplier")} {firstBinding.supplier_alias}</>}
                    {firstBinding?.po_ref && <> · {copy("采购单号", "Purchase order")} {firstBinding.po_ref}</>}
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
                      <div className="fields three">
                        <label>
                          {copy("预计到仓数量", "Expected qty")}
                          <input
                            type="number"
                            min={1}
                            value={editExpectedQty}
                            onChange={(e) => setEditExpectedQty(e.target.value)}
                          />
                        </label>
                        <label>
                          {copy("供应商简称", "Supplier alias")}
                          <input value={editSupplierAlias} onChange={(e) => setEditSupplierAlias(e.target.value)} />
                        </label>
                        <label>
                          {copy("采购单号", "PO reference")}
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
                          setActionNotice(copy(`已更新运单 ${p.tracking_norm} 的关联。`, `Updated bindings for ${p.tracking_norm}.`));
                          reloadAll();
                        }}
                      >
                        {copy("保存包裹关联", "Save Parcel Binding")}
                      </Action>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <Empty>{copy("此委托尚未登记运单。", "No seller tracking numbers registered on this order yet.")}</Empty>
        )}

        {!videoPaused && unlinkedParcels.length > 0 && (
          <div className="card" style={{ padding: 12, marginBottom: 16 }}>
            <h3 style={{ fontSize: 15, marginBottom: 6 }}>{copy("关联未委托包裹", "Link uncommissioned parcels")} ({unlinkedParcels.length})</h3>
            <div className="form">
              <label>
                {copy("选择已到仓或已预报的包裹", "Select arrived or pre-registered parcel")}
                <select value={linkAdviceId} onChange={(e) => setLinkAdviceId(e.target.value)}>
                  <option value="">{copy("请选择包裹…", "Choose parcel…")}</option>
                  {unlinkedParcels.map((u: Row) => (
                    <option key={u.advice_id} value={u.advice_id}>
                      {u.tracking_norm} ({u.package_state ?? u.transport_state})
                      {u.received_quantity != null ? copy(` · 已登记 ${u.received_quantity} 件`, ` · ${u.received_quantity} units logged`) : ""}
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
              <div className="fields three">
                <label>
                  {copy("预计到仓数量", "Expected qty")}
                  <input type="number" min={1} value={linkExpectedQty} onChange={(e) => setLinkExpectedQty(e.target.value)} />
                </label>
                <label>
                  {copy("供应商简称", "Supplier alias")}
                  <input value={linkSupplierAlias} onChange={(e) => setLinkSupplierAlias(e.target.value)} />
                </label>
                <label>
                  {copy("采购单号", "PO reference")}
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
                  setActionNotice(copy("已将包裹关联到此委托。", "Linked existing parcel to this order."));
                  reloadAll();
                }}
              >
                {copy("关联到此委托", "Link Parcel to Order")}
              </Action>
            </div>
          </div>
        )}

        {videoPaused ? <p className="notice warning" role="status">{shippingPause}</p> :
        <div className="card" style={{ padding: 12 }}>
          <h3 style={{ fontSize: 15, marginBottom: 6 }}>{copy("登记卖家运单", "Register Seller Tracking Number(s)")}</h3>
          <div className="form">
            {draftParcels.map((draft, idx) => (
              <div key={idx} className="card" style={{ padding: 10, marginBottom: 8 }}>
                <div className="row between" style={{ marginBottom: 6 }}>
                  <strong className="small">{copy("包裹", "Parcel")} {idx + 1}</strong>
                  {draftParcels.length > 1 && (
                    <button
                      type="button"
                      className="button sm"
                      onClick={() => setDraftParcels((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      {copy("移除", "Remove")}
                    </button>
                  )}
                </div>
                <div className="fields">
                  <label>
                    {copy("运单号", "Tracking number")}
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
                    {copy("承运商（选填）", "Carrier (Optional)")}
                    <select
                      value={draft.carrier_code}
                      onChange={(e) =>
                        setDraftParcels((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, carrier_code: e.target.value } : row)),
                        )
                      }
                    >
                      <option value="">{copy("自动识别", "Auto-detect")}</option>
                      {carrierChoices.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="fields three">
                  <label>
                    {copy("预计到仓数量（选填）", "Expected qty (Optional)")}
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
                    {copy("供应商简称（选填）", "Supplier alias (Optional)")}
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
                    {copy("采购单号（选填）", "PO ref (Optional)")}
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
                    <span className="small muted">{copy("关联委托分组", "Bind Service Group(s):")}</span>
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
                    <span className="small muted">{copy("关联已有资料", "Reuse Existing Step-2 Material(s):")}</span>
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
                {copy("添加运单", "+ Add another tracking number")}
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
                  setActionNotice(copy(`已登记 ${payload.length} 个卖家运单。`, `Registered ${payload.length} tracking numbers.`));
                  reloadAll();
                }}
              >
                {copy("保存运单", "Save Tracking Number(s)")}
              </Action>
            </div>
          </div>
        </div>}
      </Panel>

      {pendingAttributions.length > 0 && (
        <Panel
          title={`${copy("待确认实物归属", "Confirm item attribution")} (${pendingAttributions.length})`}
          subtitle={copy("根据仓库开箱照片确认这些实物归属哪个委托。", "Warehouse took open-box photos so you can confirm which same-category order(s) own these units.")}
          badge={<Tag tone="red">{copy("需要确认", "Action required")}</Tag>}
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
                    {copy("包裹", "Parcel")} {req.tracking_norm ?? req.package_code ?? "—"} · {copy(`实收 ${req.observed_qty} 件`, `${req.observed_qty} units observed`)}
                  </strong>
                  <Tag tone="yellow">{String(req.status)}</Tag>
                </div>
                <p className="small">{req.observed_summary}</p>
                {photoIds.length > 0 && (
                  <div className="actions flexwrap" style={{ marginBottom: 10 }}>
                    {photoIds.map((mid, idx) => (
                      <a key={mid} href={`/api/v1/media/${mid}`} target="_blank" rel="noreferrer">
                        <img className="thumb" src={`/api/v1/media/${mid}`} alt={copy(`仓库开箱照片 ${idx + 1}`, `Warehouse attribution photo ${idx + 1}`)} />
                      </a>
                    ))}
                  </div>
                )}
                <div className="form">
                  {candidates.map((cand: Row) => {
                    const key = `${cand.order_id}:${cand.service_group_id ?? ""}`;
                    return (
                      <label key={key}>
                        {copy("分配到委托", "Quantity for order")} {cand.order_public_no ?? "—"}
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
                    {copy("说明（暂存或报告发布前处置时必填）", "Note / Reason (Required for Uncommissioned Hold or Pre-Report Exit)")}
                    <input
                      value={attrReason[reqId] ?? ""}
                      onChange={(e) => setAttrReason((prev) => ({ ...prev, [reqId]: e.target.value }))}
                      placeholder={copy("填写分配、出库或暂存说明…", "Confirm split or provide exit/hold note…")}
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
                        setActionNotice(copy("已确认实物归属。", "Confirmed warehouse photo attribution."));
                        reloadAll();
                      }}
                    >
                      {copy("确认实物归属", "Confirm Order Attribution")}
                    </Action>
                    <Action
                      sm
                      run={async () => {
                        await request(`/me/parcel-attribution-requests/${encodeURIComponent(reqId)}/resolve`, "POST", {
                          action: "hold_as_uncommissioned",
                          reason: attrReason[reqId]?.trim() || "Hold as uncommissioned inventory",
                        });
                        setActionNotice(copy("已将包裹标为未委托库存。", "Marked parcel as uncommissioned inventory."));
                        reloadAll();
                      }}
                    >
                      {copy("作为未委托库存暂存", "Hold as Uncommissioned")}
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
                        setActionNotice(copy("已提交报告发布前处置申请。", "Submitted pre-report exit request."));
                        reloadAll();
                      }}
                    >
                      {copy("申请处置未委托实物", "Request Uncommissioned Exit")}
                    </Action>
                  </div>
                </div>
              </div>
            );
          })}
        </Panel>
      )}

      <Panel
        title={copy("认领包裹与报告发布前处置", "6. Claim Missing Parcel & Controlled Pre-Report Exit")}
        subtitle={copy("认领尚未关联的包裹，或提交报告发布前的处置申请。", "If your parcel arrived without an order link or you need controlled pre-report exit, submit a secure verification or exit request.")}
      >
        <div className="fields" style={{ gap: 12 }}>
          <div className="card" style={{ padding: 12 }}>
            <h3 style={{ fontSize: 15, marginBottom: 6 }}>{copy("认领包裹", "Self-Claim an Unclaimed Parcel")}</h3>
            <div className="form">
              <label>
                {copy("卖家运单号", "Seller tracking number")}
                <input value={claimTracking} onChange={(e) => setClaimTracking(e.target.value)} placeholder={copy("运单号", "Tracking #")} />
              </label>
              <label>
                {copy("承运商", "Carrier")}
                <select value={claimCarrier} onChange={(e) => setClaimCarrier(e.target.value)}>
                  <option value="">{copy("请选择承运商…", "Choose carrier…")}</option>
                  {carrierChoices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              {purchaseMaterials.length > 0 && (
                <label>
                  {copy("选择已有采购凭证（也可上传照片）", "Existing purchase proof document (Optional if uploading photo)")}
                  <select value={claimMaterialId} onChange={(e) => setClaimMaterialId(e.target.value)}>
                    <option value="">{copy("可在下方上传照片…", "Upload a photo below…")}</option>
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
                  {copy("发货截图或采购凭证照片", "Shipment screenshot / purchase proof photo")}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/heic"
                    onChange={(e) => setClaimPhotoFile(e.target.files?.[0] ?? null)}
                  />
                </label>
              )}
              <label>
                {copy("归属证明说明（选填）", "Ownership proof note (Optional)")}
                <input value={claimNote} onChange={(e) => setClaimNote(e.target.value)} placeholder={copy("例如，卖家单号或箱内物品", "e.g. Seller order #, carton contents…")} />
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
                  setActionNotice(copy("包裹认领已提交，等待仓库核验。", "Submitted parcel claim to warehouse review."));
                  reloadAll();
                }}
              >
                {copy("提交包裹认领", "Submit Parcel Claim")}
              </Action>
            </div>
          </div>

          <div className="card" style={{ padding: 12 }}>
            <h3 style={{ fontSize: 15, marginBottom: 6 }}>{copy("报告发布前处置申请", "Controlled Pre-Report Exit Request")}</h3>
            <div className="form">
              <label>
                {copy("处置方式", "Exit action")}
                <select
                  value={exitAction}
                  onChange={(e) =>
                    setExitAction(e.target.value as "return_to_seller" | "forward_domestic" | "hold_uncommissioned")
                  }
                >
                  <option value="forward_domestic">{copy("国内转寄", "Domestic forward without QC report")}</option>
                  <option value="return_to_seller">{copy("退给卖家", "Return to seller before QC report")}</option>
                  <option value="hold_uncommissioned">{copy("暂存为未委托库存", "Hold as uncommissioned inventory")}</option>
                </select>
              </label>
              <label>
                {copy("申请原因", "Exit reason")}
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
                  <option value="wrong_item">{copy("卖家发错商品", "Wrong item sent by seller")}</option>
                  <option value="cancelled_before_inspection">{copy("检测开始前取消委托", "Order cancelled before inspection")}</option>
                  <option value="uncommissioned_extra">{copy("超出委托的实物", "Uncommissioned extra items")}</option>
                  <option value="seller_return_deadline">{copy("卖家退货期限临近", "Urgent seller return deadline")}</option>
                  <option value="cannot_inspect">{copy("无法执行质检", "Cannot proceed with inspection")}</option>
                </select>
              </label>
              {parcels.length > 0 && (
                <label>
                  {copy("关联包裹（选填）", "Related parcel (Optional)")}
                  <select value={exitAdviceId} onChange={(e) => setExitAdviceId(e.target.value)}>
                    <option value="">{copy("全部包裹", "All / Order level")}</option>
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
                  <div className="fields">
                    <label>
                      {copy("收件人", "Destination recipient")}
                      <input value={exitRecipient} onChange={(e) => setExitRecipient(e.target.value)} />
                    </label>
                    <label>
                      {copy("联系电话", "Destination phone")}
                      <input value={exitPhone} onChange={(e) => setExitPhone(e.target.value)} />
                    </label>
                  </div>
                  <label>
                    {copy("收件地址", "Destination address")}
                    <input value={exitAddress} onChange={(e) => setExitAddress(e.target.value)} />
                  </label>
                </>
              )}
              <label>
                {copy("补充说明", "Customer explanation note")}
                <input
                  value={exitCustomerNote}
                  onChange={(e) => setExitCustomerNote(e.target.value)}
                  placeholder={copy("例如，卖家发错颜色，需要改寄。", "e.g. Supplier shipped wrong color; forward to alternate bay…")}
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
                  setActionNotice(copy("已提交报告发布前处置申请。", "Submitted controlled pre-report exit request."));
                  reloadAll();
                }}
              >
                {copy("提交处置申请", "Request Pre-Report Exit")}
              </Action>
            </div>
            {exitRequests.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <strong className="small">{copy("已提交的处置申请", "Submitted Exit Requests")}</strong>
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
