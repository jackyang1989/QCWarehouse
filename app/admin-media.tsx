"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import {useLocale} from "./locale-context";
import { Action, Form, Panel, RequestError, Table, Tag, request, stamp, text, useLoad, type Row } from "./ui";
import { StatusBanner } from "./admin-labels";
import { AdminCaptureVerificationPanel } from "./admin-capture-verification";
import { AdminCaptureChannelsPanel } from "./admin-capture-channels";
import type { Actor } from "../packages/core/common";

const TRUST_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "blue" | "yellow" | "red" | "gray" }> = {
  system_captured: { label_zh: "系统直采可信", label_en: "System Captured", tone: "green" },
  offline_synced: { label_zh: "离线回传可信", label_en: "Offline Synced", tone: "blue" },
  device_clock_skewed: { label_zh: "设备时钟偏差", label_en: "Clock Skewed", tone: "yellow" },
  exif_only: { label_zh: "EXIF元数据推断", label_en: "EXIF Inferred", tone: "yellow" },
  user_declared: { label_zh: "用户/员工自报", label_en: "User / Staff Declared", tone: "yellow" },
  legacy_unknown: { label_zh: "历史未知来源", label_en: "Legacy Unknown", tone: "gray" },
  device_test: { label_zh: "设备测试样张", label_en: "Device Test Shot", tone: "gray" },
};

const STATE_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "blue" | "yellow" | "red" | "gray" }> = {
  ready: { label_zh: "可用就绪", label_en: "Ready", tone: "green" },
  awaiting_upload: { label_zh: "待上传", label_en: "Awaiting Upload", tone: "yellow" },
  uploaded_unverified: { label_zh: "待校验", label_en: "Uploaded Unverified", tone: "blue" },
  scanning: { label_zh: "扫描中", label_en: "Scanning", tone: "blue" },
  processing: { label_zh: "派生处理中", label_en: "Processing", tone: "blue" },
  quarantined: { label_zh: "已隔离待复核", label_en: "Quarantined", tone: "red" },
  failed: { label_zh: "处理失败", label_en: "Failed", tone: "red" },
  cancelled: { label_zh: "已受控删除/作废", label_en: "Deleted / Voided", tone: "gray" },
};

function formatBytes(raw: unknown): string {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function AdminMediaCenterDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const l = (zh: string, en: string) => (isZh ? zh : en);
  const isSuperAdmin = actor.roles.includes("super_admin");
  const isWarehouseAdmin = actor.roles.includes("warehouse_admin") || isSuperAdmin;
  const canAccessCaptureSpike = actor.roles.some((r) => ["super_admin", "warehouse_admin", "reviewer"].includes(r));
  const searchParams = useSearchParams();
  const urlQ = (searchParams?.get("q") ?? searchParams?.get("query") ?? "").trim();
  const [viewMode, setViewMode] = useState<"table" | "gallery">("table");
  const [tab, setTab] = useState<"media" | "exports" | "retention" | "reconcile" | "capture_spike" | "capture_channels">("media");
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({
    date_basis: "uploaded_at",
    date_from: "",
    date_to: "",
    media_kind: "",
    source_trust_level: "",
    processing_state: "",
    has_report_citation: "",
    include_device_test: "false",
    q: urlQ,
  });

  useEffect(() => {
    setFilters((prev) => (prev.q === urlQ ? prev : { ...prev, q: urlQ }));
    setPage(1);
  }, [urlQ]);

  const qs = new URLSearchParams();
  qs.set("page", String(page));
  qs.set("page_size", "24");
  for (const [k, v] of Object.entries(filters)) {
    if (v) qs.set(k, v);
  }

  const mediaLoad = useLoad(`/staff/admin/media?${qs.toString()}`);
  const statsLoad = useLoad("/staff/admin/media/stats");
  const exportsLoad = useLoad("/staff/admin/media/exports");
  const retentionLoad = useLoad("/staff/admin/media/retention-requests");
  const reconcileLoad = useLoad("/staff/admin/media/reconcile");
  const tombstonesLoad = useLoad(isWarehouseAdmin ? "/staff/admin/media/recovery/tombstones" : null);

  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "error" | "success"; text: string }>();
  const [actionError, setActionError] = useState<string>();

  const items: Row[] = mediaLoad.data?.items ?? [];
  const total: number = mediaLoad.data?.total ?? 0;
  const caps = mediaLoad.data?.view_capabilities ?? {};
  const stats = statsLoad.data;

  function onErr(e: unknown) {
    setActionError(e instanceof RequestError || e instanceof Error ? e.message : l("操作失败", "Operation failed"));
  }

  function reloadAll() {
    mediaLoad.reload();
    statsLoad.reload();
    exportsLoad.reload();
    retentionLoad.reload();
    reconcileLoad.reload();
    if (isWarehouseAdmin) tombstonesLoad.reload();
  }

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{l("全局媒体与证据中心", "Global Media & Evidence Center")}</h1>
        <p className="muted">
          {l(
            "按订单、实物、包裹与设备关联溯源采集原件、时间真实性、保留冻结审批及物理字节成本核算。",
            "Trace captured originals, timestamp provenance, legal hold & retention approvals, and deduplicated physical storage accounting across linked orders, items, parcels, and devices.",
          )}
        </p>
      </div>
      {notice && <StatusBanner tone={notice.tone} title={l("媒体与证据中心", "Media & Evidence Center")}>{notice.text}</StatusBanner>}
      {actionError && <StatusBanner tone="error" title={l("操作受阻", "Action Blocked")}>{actionError}</StatusBanner>}
      {mediaLoad.error && <StatusBanner tone="error" title={l("列表加载失败", "Failed to Load List")}>{mediaLoad.error}</StatusBanner>}

      <Panel
        title={l("全局媒体与证据中心", "Global Media & Evidence Center")}
        subtitle={l("原件不可覆盖、时间与责任人真实可信、物理存储字节去重核算与历史兼容迁移对账", "Immutable originals, verified timestamps and ownership, deduplicated physical storage accounting, and legacy migration reconciliation")}
      >
        {stats && (
          <div className="split-grid" style={{ marginBottom: 14 }}>
            <div className="panel" style={{ padding: 12 }}>
              <strong>{l("真实采集与逻辑引用统计", "Verified Capture & Logical Link Stats")}</strong>
              <p className="small muted">
                {l("业务直采", "Business captures")} {stats.counts?.business_captures_count ?? 0} ·
                {" "}{l("导入", "Imported")} {stats.counts?.imported_count ?? 0} ·
                {" "}{l("客户附件", "Customer attachments")} {stats.counts?.customer_attachment_count ?? 0} ·
                {" "}{l("历史未知", "Legacy unknown")} {stats.counts?.legacy_unknown_count ?? 0} ·
                {" "}{l("报告引用/选用", "QA selected/cited")} {stats.counts?.qa_selected_or_cited_count ?? 0} ·
                {" "}{l("逻辑引用总数", "Logical entity links")} {stats.counts?.logical_entity_links_count ?? 0}
              </p>
              <p className="small muted">
                {l(
                  `去重物理对象：原件 ${stats.counts?.unique_original_objects_count ?? 0} / 派生 ${stats.counts?.unique_variant_objects_count ?? 0}（同一原图多报告引用不重复计费）`,
                  `Deduplicated physical objects: Originals ${stats.counts?.unique_original_objects_count ?? 0} / Variants ${stats.counts?.unique_variant_objects_count ?? 0} (reused photos billed once)`,
                )}
              </p>
            </div>
            <div className="panel" style={{ padding: 12 }}>
              <strong>{l("物理字节与真实成本口径", "Physical Bytes & Cost Accounting")}</strong>
              <p className="small muted">
                {l("原件", "Originals")} {formatBytes(stats.physical_bytes?.originals_bytes)} ·
                {" "}{l("派生", "Variants")} {formatBytes(stats.physical_bytes?.variants_bytes)} ·
                {" "}{l("隔离", "Quarantined")} {formatBytes(stats.physical_bytes?.quarantined_bytes)} ·
                {" "}{l("归档", "Archived")} {formatBytes(stats.physical_bytes?.archived_bytes)} ·
                {" "}{l("存量未清库", "Legacy private_files")} {formatBytes(stats.physical_bytes?.legacy_private_files_bytes)}
              </p>
              <p className="small muted">
                {l("成本口径：", "Cost basis: ")}
                <strong>
                  {stats.cost_accounting?.cost_basis === "estimated_rate_card"
                    ? l(
                        `费率估算 (${stats.cost_accounting.currency} ${(Number(stats.cost_accounting.estimated_monthly_cost_cents ?? 0) / 100).toFixed(2)}/月)`,
                        `Rate card estimate (${stats.cost_accounting.currency} ${(Number(stats.cost_accounting.estimated_monthly_cost_cents ?? 0) / 100).toFixed(2)}/mo)`,
                      )
                    : l("未知（未配置批准费率/真实账单，不以 0 冒充）", "Unknown (no approved rate card / live invoice configured; never masked as 0)")}
                </strong>
              </p>
            </div>
          </div>
        )}

        <div className="actions" style={{ marginBottom: 12 }}>
          <Action sm run={async () => setTab("media")}>{tab === "media" ? l("● 媒体列表", "● Media Library") : l("媒体列表", "Media Library")}</Action>
          <Action sm run={async () => setTab("exports")}>{tab === "exports" ? l("● 私有导出任务", "● Private Exports") : l("私有导出任务", "Private Exports")}</Action>
          <Action sm run={async () => setTab("retention")}>{tab === "retention" ? l("● 保留与删除审批", "● Retention & Deletion SoD") : l("保留与删除审批", "Retention & Deletion SoD")}</Action>
          <Action sm run={async () => setTab("reconcile")}>{tab === "reconcile" ? l("● 守恒对账与恢复", "● Recon & Recovery") : l("守恒对账与恢复", "Recon & Recovery")}</Action>
          {canAccessCaptureSpike && (
            <>
              <Action sm run={async () => setTab("capture_spike")}>{tab === "capture_spike" ? l("● 早期摄影探针", "● Capture Probe") : l("早期摄影探针", "Capture Probe")}</Action>
              <Action sm run={async () => setTab("capture_channels")}>{tab === "capture_channels" ? l("● 无线三通道协议", "● 3-Channel Wireless") : l("无线三通道协议", "3-Channel Wireless")}</Action>
            </>
          )}
        </div>

        {tab === "media" && (
          <>
            <div className="panel" style={{ padding: 12, marginBottom: 12 }}>
              <div className="actions" style={{ flexWrap: "wrap", gap: 8 }}>
                <label className="small">
                  {l("时间维度", "Date Basis")}{" "}
                  <select
                    value={filters.date_basis}
                    onChange={(e) => {
                      setFilters({ ...filters, date_basis: e.target.value });
                      setPage(1);
                    }}
                  >
                    <option value="uploaded_at">{l("按服务端上传时间", "Server received time")}</option>
                    <option value="captured_at">{l("按实际拍摄时间（未知时间不塞入）", "Actual captured time (excludes unknown)")}</option>
                  </select>
                </label>
                <label className="small">
                  {l("开始日期", "From")}{" "}
                  <input
                    type="date"
                    value={filters.date_from}
                    onChange={(e) => {
                      setFilters({ ...filters, date_from: e.target.value });
                      setPage(1);
                    }}
                  />
                </label>
                <label className="small">
                  {l("结束日期", "To")}{" "}
                  <input
                    type="date"
                    value={filters.date_to}
                    onChange={(e) => {
                      setFilters({ ...filters, date_to: e.target.value });
                      setPage(1);
                    }}
                  />
                </label>
                <label className="small">
                  {l("类型", "Kind")}{" "}
                  <select
                    value={filters.media_kind}
                    onChange={(e) => {
                      setFilters({ ...filters, media_kind: e.target.value });
                      setPage(1);
                    }}
                  >
                    <option value="">{l("全部", "All")}</option>
                    <option value="photo">{l("照片", "Photo")}</option>
                    <option value="video">{l("视频", "Video")}</option>
                    <option value="document">{l("文档", "Document")}</option>
                  </select>
                </label>
                <label className="small">
                  {l("可信度", "Trust Level")}{" "}
                  <select
                    value={filters.source_trust_level}
                    onChange={(e) => {
                      setFilters({ ...filters, source_trust_level: e.target.value });
                      setPage(1);
                    }}
                  >
                    <option value="">{l("全部", "All")}</option>
                    <option value="system_captured">{l("系统直采", "System captured")}</option>
                    <option value="offline_synced">{l("离线同步", "Offline synced")}</option>
                    <option value="device_clock_skewed">{l("时钟偏差", "Clock skewed")}</option>
                    <option value="exif_only">{l("EXIF推断", "EXIF inferred")}</option>
                    <option value="user_declared">{l("用户声明", "User declared")}</option>
                    <option value="legacy_unknown">{l("历史未知", "Legacy unknown")}</option>
                  </select>
                </label>
                <label className="small">
                  {l("状态", "State")}{" "}
                  <select
                    value={filters.processing_state}
                    onChange={(e) => {
                      setFilters({ ...filters, processing_state: e.target.value });
                      setPage(1);
                    }}
                  >
                    <option value="">{l("全部", "All")}</option>
                    <option value="ready">{l("就绪", "Ready")}</option>
                    <option value="quarantined">{l("隔离", "Quarantined")}</option>
                    <option value="awaiting_upload">{l("待传", "Awaiting upload")}</option>
                    <option value="failed">{l("失败", "Failed")}</option>
                    <option value="cancelled">{l("已删除/作废", "Deleted / voided")}</option>
                  </select>
                </label>
                <label className="small">
                  {l("关键词", "Keyword")}{" "}
                  <input
                    placeholder={l("订单号 / 实物码 / SHA256", "Order # / Item Code / SHA256")}
                    value={filters.q}
                    onChange={(e) => {
                      setFilters({ ...filters, q: e.target.value });
                      setPage(1);
                    }}
                  />
                </label>
                <Action sm run={async () => setViewMode(viewMode === "table" ? "gallery" : "table")}>
                  {viewMode === "table" ? l("切换图库视图", "Gallery View") : l("切换表格视图", "Table View")}
                </Action>
              </div>
              <p className="small muted" style={{ marginTop: 6 }}>
                {l(
                  `共 ${total} 条证据（第 ${page} 页，严格按 RBAC 作用域分页，列表不预载高清原件与视频流；${mediaLoad.data?.disclaimers?.employee_count ?? ""}）`,
                  `${total} evidence record(s) (Page ${page}, RBAC-scoped pagination; HD originals & video streams are not preloaded in list view; ${mediaLoad.data?.disclaimers?.employee_count ?? ""})`,
                )}
              </p>
            </div>

            {viewMode === "table" ? (
              <Table
                headers={[l("媒体与来源", "Media & Source"), l("时间真实性", "Time Provenance"), l("设备与责任人员", "Device & Owner"), l("业务关联", "Linked Entities"), l("状态 / 规格", "State / Spec"), l("详情", "Detail")]}
                rows={items.map((item) => {
                  const trEntry = TRUST_TONE[item.source_trust_level];
                  const stEntry = STATE_TONE[item.processing_state];
                  const trLabel = trEntry ? (isZh ? trEntry.label_zh : trEntry.label_en) : item.source_trust_level;
                  const trTone = trEntry?.tone ?? ("gray" as const);
                  const stLabel = stEntry ? (isZh ? stEntry.label_zh : stEntry.label_en) : item.processing_state;
                  const stTone = stEntry?.tone ?? ("gray" as const);
                  return [
                    <div key="id" className="cell-stack">
                      <code className="code">{item.capture_key}</code>
                      <Tag tone={trTone}>{trLabel}</Tag>
                      <small className="muted">{item.source_type} · {item.evidence_purpose}</small>
                    </div>,
                    <div key="t" className="cell-stack">
                      <span>{l("拍摄：", "Captured: ")}{item.actual_captured_at ? stamp(item.actual_captured_at) : l(`未知 (${item.time_unknown_reason ?? "legacy"})`, `Unknown (${item.time_unknown_reason ?? "legacy"})`)}</span>
                      <small className="muted">{l("上传：", "Uploaded: ")}{stamp(item.server_received_at)} · {l("来源：", "Source: ")}{item.time_source}</small>
                    </div>,
                    <div key="who" className="cell-stack">
                      <span>
                        {l("设备：", "Device: ")}
                        {item.device_code ? (
                          <Link className="code" href={`/admin/devices`}>{item.device_code}</Link>
                        ) : (
                          l("未知/非直采", "Unknown / Non-direct")
                        )}
                      </span>
                      <small className="muted">
                        {l("拍摄责任：", "Author: ")}{item.capture_author_name ?? l("未知", "Unknown")} · {l("上传：", "Uploader: ")}{item.uploader_name ?? item.uploader_user_id}
                      </small>
                    </div>,
                    <div key="links" className="cell-stack">
                      {(item.links ?? []).length === 0 ? (
                        <small className="muted">{l("未关联业务对象", "Unlinked")}</small>
                      ) : (
                        (item.links ?? []).slice(0, 3).map((lnk: Row, idx: number) => {
                          const label = `${lnk.entity_type}: ${lnk.order_no ?? lnk.item_code ?? lnk.package_code ?? String(lnk.entity_id ?? "").slice(0, 8)}`;
                          const href =
                            lnk.entity_type === "order" && lnk.entity_id
                              ? `/admin/orders/${lnk.entity_id}`
                              : lnk.entity_type === "warehouse_item" && lnk.entity_id
                                ? `/wh/items/${lnk.entity_id}`
                                : lnk.entity_type === "package" && lnk.entity_id
                                  ? `/wh/packages/${lnk.entity_id}`
                                  : lnk.entity_type === "inspection_task" && lnk.entity_id
                                    ? `/wh/task/${lnk.entity_id}`
                                    : lnk.org_id
                                      ? `/admin/customers/${lnk.org_id}`
                                      : null;
                          return href ? (
                            <Link key={idx} className="small code" href={href}>{label}</Link>
                          ) : (
                            <small key={idx} className="code">{label}</small>
                          );
                        })
                      )}
                    </div>,
                    <div key="st" className="cell-stack">
                      <Tag tone={stTone}>{stLabel}</Tag>
                      {item.legal_hold && <Tag tone="red">{l("争议冻结", "Legal Hold")}</Tag>}
                      <small className="muted">{item.original_mime} · {formatBytes(item.original_size_bytes)}</small>
                    </div>,
                    <Link key="go" className="button small" href={item.detail_path}>{l("查看详情", "Open Detail")}</Link>,
                  ];
                })}
              />
            ) : (
              <div className="split-grid">
                {items.map((item) => {
                  const stEntry = STATE_TONE[item.processing_state];
                  const stLabel = stEntry ? (isZh ? stEntry.label_zh : stEntry.label_en) : item.processing_state;
                  const stTone = stEntry?.tone ?? ("gray" as const);
                  return (
                    <div key={item.id} className="panel" style={{ padding: 12 }}>
                      <div className="actions" style={{ justifyContent: "space-between" }}>
                        <strong>{item.media_kind.toUpperCase()}</strong>
                        <Tag tone={stTone}>{stLabel}</Tag>
                      </div>
                      <code className="code">{item.capture_key}</code>
                      {!item.deleted && (item.thumbnail_variant_id || item.poster_variant_id) ? (
                        <div style={{ margin: "8px 0" }}>
                          {/* Gallery view only renders small thumbnails, never HD originals */}
                          <img
                            src={`/api/v1/staff/admin/media/${item.id}/stream?variant=${item.thumbnail_variant_id ? "thumbnail" : "video_poster"}`}
                            alt={item.capture_key}
                            style={{ maxWidth: "100%", maxHeight: 160, borderRadius: 6 }}
                          />
                        </div>
                      ) : (
                        <p className="small muted">{item.deleted ? l("已受控删除不可播放", "Controlled deleted; unplayable") : l("无缩略图 / 仅查看详情", "No thumbnail / view details")}</p>
                      )}
                      <p className="small muted">
                        {l("拍摄：", "Captured: ")}{item.actual_captured_at ? stamp(item.actual_captured_at) : l("未知", "Unknown")} · {formatBytes(item.original_size_bytes)}
                      </p>
                      {(item.links ?? []).length > 0 && (
                        <div className="actions" style={{ marginBottom: 8 }}>
                          {(item.links ?? []).slice(0, 2).map((lnk: Row, idx: number) => {
                            const label = String(lnk.order_no ?? lnk.item_code ?? lnk.package_code ?? lnk.entity_type);
                            const href =
                              lnk.entity_type === "order" && lnk.entity_id
                                ? `/admin/orders/${lnk.entity_id}`
                                : lnk.entity_type === "warehouse_item" && lnk.entity_id
                                  ? `/wh/items/${lnk.entity_id}`
                                  : lnk.entity_type === "package" && lnk.entity_id
                                    ? `/wh/packages/${lnk.entity_id}`
                                    : lnk.entity_type === "inspection_task" && lnk.entity_id
                                      ? `/wh/task/${lnk.entity_id}`
                                      : null;
                            return href ? (
                              <Link key={idx} className="button sm ghost" href={href}>{label}</Link>
                            ) : null;
                          })}
                        </div>
                      )}
                      <Link className="button small" href={item.detail_path}>{l("进入证据详情", "Open Evidence Detail")}</Link>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="actions" style={{ marginTop: 12 }}>
              <Action sm disabled={page <= 1} run={async () => setPage(Math.max(1, page - 1))}>{l("上一页", "Previous")}</Action>
              <span className="small muted">{l(`第 ${page} 页 / 共 ${Math.max(1, Math.ceil(total / 24))} 页`, `Page ${page} of ${Math.max(1, Math.ceil(total / 24))}`)}</span>
              <Action sm disabled={page * 24 >= total} run={async () => setPage(page + 1)}>{l("下一页", "Next")}</Action>
            </div>
          </>
        )}

        {tab === "exports" && (
          <div className="stack">
            {caps.can_export && (
              <Form
                label={l("创建私有受控导出清单", "Create Private Controlled Export Manifest")}
                run={async (f) => {
                  setActionError(undefined);
                  try {
                    const res = await request("/staff/admin/media/exports", "POST", {
                      purpose_reason: text(f, "purpose_reason"),
                      max_items: Number(text(f, "max_items") || 100),
                      include_originals: false,
                    });
                    setNotice({
                      tone: "success",
                      text: l(
                        `导出任务已生成：${res.job?.job_key}（SHA256 ${res.job?.manifest_sha256?.slice(0, 12)}…）`,
                        `Export job created: ${res.job?.job_key} (SHA256 ${res.job?.manifest_sha256?.slice(0, 12)}...)`,
                      ),
                    });
                    reloadAll();
                  } catch (e) {
                    onErr(e);
                  }
                }}
              >
                <div className="filters-grid">
                  <label>
                    {l("导出原因与合规用途（必填）", "Export Reason & Compliance Purpose (Required)")}
                    <input type="text" name="purpose_reason" required minLength={4} placeholder={l("例如：QA合规模板归档审计", "e.g. QA compliance audit archive")} />
                  </label>
                  <label>
                    {l("最大条数（1–500）", "Max Items (1–500)")}
                    <input type="number" name="max_items" defaultValue="100" min={1} max={500} required />
                  </label>
                </div>
              </Form>
            )}
            <Table
              headers={[l("任务号", "Job #"), l("申请原因", "Purpose"), l("包含原件", "Originals"), l("条数/字节", "Count / Bytes"), l("清单哈希", "Manifest SHA"), l("状态", "State"), l("操作", "Action")]}
              rows={(exportsLoad.data?.exports ?? []).map((ex: Row) => [
                <code key="k" className="code">{ex.job_key}</code>,
                <span key="r">{ex.purpose_reason}</span>,
                <Tag key="o" tone={ex.include_originals ? "red" : "green"}>{ex.include_originals ? l("含原件引用", "Includes Originals") : l("仅清单摘要", "Manifest Only")}</Tag>,
                <span key="c">{l(`${ex.exported_count} 条`, `${ex.exported_count} item(s)`)} · {formatBytes(ex.total_bytes)}</span>,
                <code key="h" className="code">{ex.manifest_sha256 ? `${ex.manifest_sha256.slice(0, 14)}…` : "-"}</code>,
                <Tag key="s" tone={ex.status === "completed" ? "green" : ex.status === "cancelled" ? "gray" : "yellow"}>{ex.status}</Tag>,
                ex.status === "completed" ? (
                  <Action
                    key="cancel"
                    sm
                    run={async () => {
                      try {
                        await request(`/staff/admin/media/exports/${ex.id}/cancel`, "POST", {});
                        reloadAll();
                      } catch (e) {
                        onErr(e);
                      }
                    }}
                  >
                    {l("撤销导出", "Revoke Export")}
                  </Action>
                ) : (
                  <span key="n" className="small muted">-</span>
                ),
              ])}
            />
          </div>
        )}

        {tab === "retention" && (
          <Table
            headers={[l("证据", "Evidence"), l("动作", "Action"), l("申请人 / 原因", "Requester / Reason"), l("影响范围快照", "Impact Snapshot"), l("状态", "State"), l("审批 (SoD)", "Approval (SoD)")]}
            rows={(retentionLoad.data?.requests ?? []).map((rr: Row) => [
              <div key="ev" className="cell-stack">
                <code className="code">{rr.capture_key}</code>
                <Link className="small" href={`/admin/media/${rr.evidence_id}`}>{l("查看证据", "Open Evidence")}</Link>
              </div>,
              <Tag key="act" tone={rr.action_type === "controlled_delete" ? "red" : "blue"}>{rr.action_type}</Tag>,
              <div key="why" className="cell-stack">
                <span>{rr.requested_by_name ?? rr.requested_by}</span>
                <small className="muted">{rr.reason}</small>
              </div>,
              <small key="imp" className="code">{JSON.stringify(rr.impact_snapshot)}</small>,
              <Tag key="st" tone={rr.status === "executed" ? "green" : rr.status === "failed" || rr.status === "rejected" ? "red" : "yellow"}>{rr.status}</Tag>,
              rr.status === "pending" && isWarehouseAdmin ? (
                <div key="ops" className="actions">
                  <Action
                    sm
                    run={async () => {
                      try {
                        await request(`/staff/admin/media/retention-requests/${rr.id}/decide`, "POST", { decision: "approve" });
                        reloadAll();
                      } catch (e) {
                        onErr(e);
                      }
                    }}
                  >
                    {l("批准执行", "Approve")}
                  </Action>
                  <Action
                    sm
                    run={async () => {
                      try {
                        await request(`/staff/admin/media/retention-requests/${rr.id}/decide`, "POST", { decision: "reject", note: l("管理员驳回", "Rejected by admin") });
                        reloadAll();
                      } catch (e) {
                        onErr(e);
                      }
                    }}
                  >
                    {l("驳回", "Reject")}
                  </Action>
                </div>
              ) : (
                <span key="done" className="small muted">{rr.execution_error ?? rr.decision_note ?? "-"}</span>
              ),
            ])}
          />
        )}

        {tab === "reconcile" && (
          <div className="stack">
            <div className="actions">
              {isWarehouseAdmin && (
                <Action
                  run={async () => {
                    try {
                      const res = await request("/staff/admin/media/reconcile", "POST", {});
                      setNotice({
                        tone: "info",
                        text: l(`守恒对账完成：发现 ${res.anomalies_detected} 项异常。`, `Reconciliation finished: ${res.anomalies_detected} anomaly(ies) detected.`),
                      });
                      reloadAll();
                    } catch (e) {
                      onErr(e);
                    }
                  }}
                >
                  {l("运行证据守恒对账", "Run Evidence Conservation Recon")}
                </Action>
              )}
              {isWarehouseAdmin && (
                <Action
                  run={async () => {
                    try {
                      const res = await request("/staff/evidence/cleanup-expired", "POST", { min_age_minutes: 60 });
                      setNotice({
                        tone: "info",
                        text: l(
                          `已清理 ${res.cleaned ?? 0} 条超过 60 分钟未完成的过期上传记录（已保护所有有效引用与法定保全文件）。`,
                          `Cleaned up ${res.cleaned ?? 0} expired unfinished upload(s) older than 60 minutes (legal-hold and referenced objects protected).`,
                        ),
                      });
                      reloadAll();
                    } catch (e) {
                      onErr(e);
                    }
                  }}
                >
                  {l("清理过期未完成上传", "Clean Up Expired Unfinished Uploads")}
                </Action>
              )}
              {isSuperAdmin && (
                <Action
                  run={async () => {
                    try {
                      const res = await request("/staff/admin/media/recovery/replay-tombstones", "POST", {});
                      setNotice({
                        tone: "success",
                        text: l(
                          `已重放 ${res.replayed_tombstones} 条撤销墓碑（阻断旧设备 ${res.devices_enforced} 台）。`,
                          `Replayed ${res.replayed_tombstones} revocation tombstone(s) (enforced across ${res.devices_enforced} device(s)).`,
                        ),
                      });
                      reloadAll();
                    } catch (e) {
                      onErr(e);
                    }
                  }}
                >
                  {l("恢复后重放撤销墓碑 (MFA)", "Replay Revocation Tombstones Post-Restore (MFA)")}
                </Action>
              )}
            </div>

            {isSuperAdmin && (
              <details>
                <summary className="button sm">{l("登记存储费用单价卡", "Add Storage Cost Rate Card")}</summary>
                <Form
                  label={l("发布费用单价卡", "Create Rate Card")}
                  run={async (f) => {
                    try {
                      const res = await request("/staff/admin/media/rate-cards", "POST", {
                        currency: text(f, "currency").toUpperCase(),
                        rate_version: text(f, "rate_version"),
                        storage_gb_month_cents: Number(text(f, "storage_gb_month_cents")) || 0,
                        ...(text(f, "egress_gb_cents") ? { egress_gb_cents: Number(text(f, "egress_gb_cents")) } : {}),
                        ...(text(f, "class_a_per_million_cents") ? { class_a_per_million_cents: Number(text(f, "class_a_per_million_cents")) } : {}),
                        ...(text(f, "class_b_per_million_cents") ? { class_b_per_million_cents: Number(text(f, "class_b_per_million_cents")) } : {}),
                        ...(text(f, "storage_instance_id") ? { storage_instance_id: text(f, "storage_instance_id") } : {}),
                      });
                      setNotice({
                        tone: "success",
                        text: l(
                          `已发布存储费率版本 ${res.rate_version ?? text(f, "rate_version")}。`,
                          `Created storage rate card version ${res.rate_version ?? text(f, "rate_version")}.`,
                        ),
                      });
                      reloadAll();
                    } catch (e) {
                      onErr(e);
                    }
                  }}
                >
                  <div className="grid two">
                    <label>{l("费率版本标识", "Rate Version")}<input name="rate_version" required placeholder="2026-Q4-v1" /></label>
                    <label>{l("计价币种", "Currency")}
                      <select name="currency" defaultValue="USD">
                        <option value="USD">USD</option>
                        <option value="CNY">CNY</option>
                      </select>
                    </label>
                  </div>
                  <div className="grid two">
                    <label>{l("月存储单价（分 / GB·月）", "Storage cents / GB·month")}<input name="storage_gb_month_cents" type="number" min={0} required defaultValue={150} /></label>
                    <label>{l("下行流量单价（分 / GB，选填）", "Egress cents / GB (optional)")}<input name="egress_gb_cents" type="number" min={0} /></label>
                  </div>
                  <div className="grid two">
                    <label>{l("Class A 请求费（分 / 百万次，选填）", "Class A / 1M cents (optional)")}<input name="class_a_per_million_cents" type="number" min={0} /></label>
                    <label>{l("Class B 请求费（分 / 百万次，选填）", "Class B / 1M cents (optional)")}<input name="class_b_per_million_cents" type="number" min={0} /></label>
                  </div>
                  <label>{l("限定存储实例 UUID（留空全局生效）", "Storage Instance UUID (optional)")}<input name="storage_instance_id" /></label>
                </Form>
              </details>
            )}

            <Table
              headers={[l("异常类型", "Anomaly Type"), l("严重度", "Severity"), l("详情", "Details"), l("状态", "State"), l("操作", "Action")]}
              rows={(reconcileLoad.data?.anomalies ?? []).map((a: Row) => [
                <code key="t" className="code">{a.anomaly_type}</code>,
                <Tag key="sev" tone={a.severity === "critical" || a.severity === "high" ? "red" : "yellow"}>{a.severity}</Tag>,
                <small key="d" className="code">{JSON.stringify(a.details)}</small>,
                <Tag key="st" tone={a.status === "resolved" ? "green" : "yellow"}>{a.status}</Tag>,
                a.status !== "resolved" && isWarehouseAdmin ? (
                  <Action
                    key="res"
                    sm
                    run={async () => {
                      try {
                        await request(`/staff/admin/media/reconcile/anomalies/${a.id}/resolve`, "POST", { note: l("管理员核查确认已解决", "Admin verified resolution") });
                        reloadAll();
                      } catch (e) {
                        onErr(e);
                      }
                    }}
                  >
                    {l("标记已核销", "Mark Resolved")}
                  </Action>
                ) : (
                  <span key="done" className="small muted">{a.resolution_note ?? "-"}</span>
                ),
              ])}
            />
          </div>
        )}
        {tab === "capture_spike" && canAccessCaptureSpike && <AdminCaptureVerificationPanel />}
        {tab === "capture_channels" && canAccessCaptureSpike && <AdminCaptureChannelsPanel />}
      </Panel>
    </div>
  );
}

function useEvidenceWords() {
  const {locale}=useLocale();
  return (zh:string,en:string)=>locale==="zh-CN"?zh:en;
}

function EvidencePreview({id,variant,video=false,refresh}:{id:string;variant:"original"|"annotated"|"thumbnail"|"video_poster";video?:boolean;refresh:()=>void}) {
  const l=useEvidenceWords();
  const [attempt,retry]=useState(0);
  const [state,change]=useState<"pending"|"loaded"|"error">("pending");
  const src="/api/v1/staff/admin/media/"+id+"/stream?variant="+variant+(attempt?"&retry="+attempt:"");
  const label=variant==="original"?l("原件","Original"):variant==="annotated"?l("标注图","Annotation"):variant==="video_poster"?l("视频封面","Poster"):l("缩略图","Thumbnail");
  if(state==="error")return <div className="notice warning" role="alert">
    <p>{label}{l("读取失败，未能核实内容。请确认网络、访问权限和存储状态。"," could not be verified. Check the connection, permissions and storage status.")}</p>
    <button type="button" className="button sm" onClick={()=>{refresh();change("pending");retry(n=>n+1);}}>{l("重新读取","Retry: ")}{label}</button>
  </div>;
  return <>
    {video ? <video controls preload="metadata" style={{width:"100%",maxHeight:320}} src={src}
      onLoadedData={()=>change("loaded")} onError={()=>change("error")}/> :
      <img src={src} alt={label} style={{maxWidth:"100%",borderRadius:6}}
        onLoad={()=>change("loaded")} onError={()=>change("error")}/>}
    <p role="status" className="small muted">{state==="loaded" ? (video?l("视频首帧已载入","First frame loaded"):label+l("已载入"," loaded")) :
      (video?l("播放后核实视频内容","Play to verify the video"):l("正在读取","Loading ")+label+"…")}</p>
  </>;
}

export function AdminMediaDetailDesk({ id, actor }: { id: string; actor: Actor }) {
  const l=useEvidenceWords();
  const detailLoad = useLoad(`/staff/admin/media/${id}`);
  const [actionError, setActionError] = useState<string>();
  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "error" | "success"; text: string }>();

  const data = detailLoad.data;
  const record = data?.record;
  const variants: Row[] = data?.variants ?? [];
  const annotatedVariant = variants.find((v) => v.variant_kind === "annotated");
  const preview=variants.find((v)=>v.variant_kind==="thumbnail"||v.variant_kind==="video_poster");

  if (detailLoad.error) {
    return <StatusBanner tone="error" title={l("无法读取媒体详情","Unable to open evidence")}>{detailLoad.error}</StatusBanner>;
  }
  if (!record) {
    return <Panel title={l("媒体证据详情","Evidence details")}>{l("正在加载证据档案…","Loading evidence…")}</Panel>;
  }

  return (
    <div className="stack">
      {notice && <StatusBanner tone={notice.tone} title={l("媒体详情操作", "Media Action")}>{notice.text}</StatusBanner>}
      {actionError && <StatusBanner tone="error" title={l("操作受阻", "Action Blocked")}>{actionError}</StatusBanner>}

      <Panel
        title={<span style={{overflowWrap:"anywhere"}}>{l("媒体证据详情 · ","Evidence details · ")}{record.capture_key}</span>}
        subtitle={<span style={{overflowWrap:"anywhere"}}>{l("原件 SHA-256: ","Original SHA-256: ")}{record.original_sha256}</span>}
      >
        <div className="actions" style={{ marginBottom: 12 }}>
          <Link className="button small" href="/admin/media">{l("返回媒体中心","Back to media")}</Link>
          <Tag tone={record.deleted ? "red" : STATE_TONE[record.processing_state]?.tone ?? "gray"}>
            {record.deleted ? l("已受控删除/作废","Deleted or voided") : l(STATE_TONE[record.processing_state]?.label_zh ?? record.processing_state, STATE_TONE[record.processing_state]?.label_en ?? record.processing_state.replaceAll("_"," "))}
          </Tag>
          {record.legal_hold && <Tag tone="red">{l("争议法律保全锁定","Legal hold")}</Tag>}
        </div>

        <div className="split-grid" style={{ marginBottom: 14 }}>
          <div className="panel" style={{ padding: 12 }}>
            <strong>{l("不可变原始证据对照","Original evidence and derivatives")}</strong>
            {record.deleted || record.processing_state==="cancelled" ? (
              <StatusBanner tone="warning" title={l("原件已归档或作废","Archived or voided")}>{l("该记录不再提供原件预览。","This record no longer provides the original.")}</StatusBanner>
            ) : !data?.view_capabilities?.can_download_original ? (
              <>
                <p className="notice">{l("当前岗位无原件访问权限。这里只显示已授权的摘要或预览。","Your role may view only authorized metadata and previews, not the original.")}</p>
                {preview && <EvidencePreview key={id+preview.id} id={id} variant={preview.variant_kind} refresh={detailLoad.reload}/>}
              </>
            ) : !record.original_ready || record.storage_object_status!=="ready" ? (
              <div className="notice warning">{l("原件尚未就绪，当前不能核实原件内容。","The original is not ready for verification.")}
                <button className="button sm" type="button" onClick={detailLoad.reload}>{l("重新核实状态","Refresh status")}</button>
              </div>
            ) : record.media_kind === "video" ? (
              <EvidencePreview key={id} id={id} video variant="original" refresh={detailLoad.reload}/>
            ) : record.media_kind === "photo" ? (
              <div className="split-grid">
                <div>
                  <p className="small muted">{l("原始件（未裁切/未标注）","Original (no crop or annotation)")}</p>
                  <EvidencePreview key={id} id={id} variant="original" refresh={detailLoad.reload}/>
                </div>
                {annotatedVariant && (
                  <div>
                    <p className="small muted">{l("派生标注图 v","Annotation v")}{annotatedVariant.variant_version}</p>
                    <EvidencePreview key={id+annotatedVariant.id} id={id} variant="annotated" refresh={detailLoad.reload}/>
                  </div>
                )}
              </div>
            ) : (
              <p className="small muted">{l("文档原件 · ","Original document · ")}{record.original_mime} · {formatBytes(record.original_size_bytes)}{l("（未载入内容）"," (contents not loaded)")}</p>
            )}
          </div>

          <div className="panel" style={{ padding: 12 }}>
            <strong>{l("溯源、时间真实性与责任快照","Provenance, timing and responsibility")}</strong>
            <p className="small">{l("来源类型：","Source: ")}{record.source_type}{l("（可信度："," (trust: ")}{record.source_trust_level}{l("）",")")}</p>
            <p className="small">{l("实际采集时间：","Captured: ")}{record.actual_captured_at ? stamp(record.actual_captured_at) : l("未知","Unknown")+" ("+(record.time_unknown_reason??"-")+")"}</p>
            <p className="small">{l("时间来源：","Time source: ")}{record.time_source}{l(" · 时钟偏差告警："," · Clock alert: ")}{record.clock_skew_flagged ? l("是","Yes") : l("否","No")}</p>
            <p className="small">{l("服务端接收：","Received: ")}{stamp(record.server_received_at)}{l(" · 校验完成："," · Verified: ")}{record.server_verified_at ? stamp(record.server_verified_at) : "-"}</p>
            <p className="small">{l("设备：","Device: ")}{record.device_code ?? l("未知","Unknown")}{l("（当前状态 "," (current status ")}{record.device_approval_status ?? "-"}{l(" / 授权世代 "," / access generation ")}{record.device_auth_generation ?? "-"}{l("）",")")}</p>
            <p className="small">{l("采集责任员工：","Photographer: ")}{record.capture_author_name ?? l("未知","Unknown")}{l(" · 上传员："," · Uploaded by: ")}{record.uploader_name ?? record.uploader_user_id}</p>
            <p className="small">{l("存储实例：","Storage: ")}{record.storage_instance_key ?? record.storage_provider_key}{l(" · 对象状态："," · Object status: ")}{record.storage_object_status}</p>
          </div>
        </div>

        <Panel title={l("业务关联与深链接","Related business records")}>
          <Table
            headers={[l("对象类型","Type"), l("业务编号/ID","Reference"), l("角色","Role"), l("组织","Organization"), l("深链接","Link")]}
            rows={(data.links ?? []).map((link: Row) => [
              <Tag key="t" tone="blue">{link.entity_type}</Tag>,
              <code key="c" className="code">{link.order_no ?? link.item_code ?? link.package_code ?? link.entity_id}</code>,
              <span key="r">{link.link_role} ({link.status})</span>,
              <span key="o">{link.org_name ?? link.org_id ?? "-"}</span>,
              link.deep_link ? <Link key="go" className="button small" href={link.deep_link}>{l("跳转","Open")}</Link> : <span key="n">-</span>,
            ])}
          />
        </Panel>

        {actor.roles.some((r) => ["inspector", "reviewer", "warehouse_admin", "super_admin"].includes(r)) && (
          <Panel title={l("保留策略、冻结、隔离与受控删除申请","Retention, hold, quarantine and deletion requests")}>
            <Form
              label={l("提交媒体生命周期处置申请","Submit request")}
              run={async (f) => {
                setActionError(undefined);
                try {
                  await request(`/staff/admin/media/${record.id}/retention-requests`, "POST", {
                    action_type: text(f, "action_type"),
                    reason: text(f, "reason"),
                  });
                  setNotice({ tone: "success", text: l("已创建生命周期审批请求，高风险删除与解冻需另一名超管复核。","Request created. Deletion and releasing a legal hold require independent administrator review.") });
                  detailLoad.reload();
                } catch (e) {
                  setActionError(e instanceof RequestError || e instanceof Error ? e.message : l("提交失败","Request failed"));
                }
              }}
            >
              <div className="filters-grid">
                <label>
                  {l("动作类型","Action")}
                  <select name="action_type" defaultValue="set_legal_hold">
                    <option value="quarantine">{l("quarantine（隔离）","Quarantine")}</option>
                    <option value="release_quarantine">{l("release_quarantine（解除隔离）","Release quarantine")}</option>
                    <option value="set_legal_hold">{l("set_legal_hold（争议冻结）","Apply legal hold")}</option>
                    <option value="release_legal_hold">{l("release_legal_hold（解冻 - SoD）","Release legal hold (independent review)")}</option>
                    <option value="archive">{l("archive（归档）","Archive")}</option>
                    <option value="restore_archived">{l("restore_archived（从归档恢复）","Restore archive")}</option>
                    <option value="controlled_delete">{l("controlled_delete（受控删除 - SoD）","Controlled deletion (independent review)")}</option>
                  </select>
                </label>
                <label>
                  {l("依据与审批理由（必填）","Reason and evidence (required)")}
                  <input type="text" name="reason" required minLength={4} placeholder={l("说明合法原因或工单号","Grounds or case number")} />
                </label>
              </div>
            </Form>
          </Panel>
        )}
      </Panel>
    </div>
  );
}
