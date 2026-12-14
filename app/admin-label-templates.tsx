"use client";

import { useEffect, useState } from "react";
import { BilingualEntityPanel } from "./bilingual-editor";
import { Action, Tag, request, useLoad } from "./ui";
import { StatusBanner } from "./admin-labels";
import type { LayoutBlock } from "../packages/core/print-bridge-protocol";

type ActorProp = {
  id: string;
  kind: "staff" | "customer";
  roles: string[];
  permissions?: string[];
};

type LabelTemplateRow = {
  id: string;
  template_code: string;
  label_type: string;
  name_zh: string;
  name_en: string;
  is_default: boolean;
  active_version_id: string | null;
  active_version_no?: number;
  size_preset?: string;
  width_mm?: number;
  height_mm?: number;
  dpi?: number;
  barcode_format?: string;
  status: string;
};

type TemplateVersionRow = {
  id: string;
  version_no: number;
  status: "draft" | "published" | "archived";
  size_preset: string;
  width_mm: number;
  height_mm: number;
  dpi: number;
  media_type: string;
  barcode_format: "CODE_128B" | "QR" | "CODE_128B_AND_QR";
  default_copies: number;
  layout_blocks: LayoutBlock[];
  published_at: string | null;
};

type PrinterDeviceRow = {
  device_id: string;
  device_code: string;
  warehouse_code: string;
  warehouse_name_zh: string;
  device_role: "printer" | "scanner";
  manufacturer: string | null;
  model: string | null;
  approval_status: string;
  online_status: string;
  print_mode: "browser_pdf" | "local_bridge" | "cloud_reserved" | null;
  protocol: string | null;
  dpi: number | null;
  bridge_endpoint_url: string | null;
  bridge_whitelist_printer_name: string | null;
  bridge_paired: boolean | null;
};

type PrintJobRow = {
  id: string;
  job_no: string;
  label_type: string;
  print_mode: string;
  effective_mode: string;
  fallback_used: boolean;
  fallback_reason: string | null;
  protocol: string;
  dpi: number;
  size_preset: string;
  copies: number;
  is_test: boolean;
  reprint_reason: string | null;
  status: string;
  total_items: number;
  printed_items: number;
  verified_items: number;
  failed_items: number;
  template_code: string | null;
  device_code: string | null;
  created_at: string;
};

type PrintJobItemRow = {
  id: string;
  seq_no: number;
  target_type: string;
  entity_code: string;
  label_serial: string;
  is_reprint: boolean;
  print_sequence_no: number;
  status: string;
  voided_reason: string | null;
  last_error_message: string | null;
};

const LABEL_TYPE_LABELS: Record<string, string> = {
  item: "实物标签 (Item)",
  package: "入库包裹 (Package)",
  location: "库位标签 (Location)",
  reference_seal: "确认样封存 (Seal)",
  exception_quarantine: "异常隔离 (Quarantine)",
  outbound_carton: "出库箱贴 (Outbound)",
  tote_station_device: "周转箱/工位/设备",
};

export function AdminLabelTemplatesDesk({ actor }: { actor: ActorProp }) {
  const [tab, setTab] = useState<"templates" | "printers" | "jobs">("templates");
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [selectedTplId, setSelectedTplId] = useState<string>("");
  const [testPrintRes, setTestPrintRes] = useState<Record<string, any> | null>(null);
  const [blocksDraft, setBlocksDraft] = useState<LayoutBlock[]>([]);
  const [editingVerId, setEditingVerId] = useState<string>("");
  const [verSizePreset, setVerSizePreset] = useState<string>("standard_80x50");
  const [verWidthMm, setVerWidthMm] = useState<number>(80);
  const [verHeightMm, setVerHeightMm] = useState<number>(50);
  const [verDpi, setVerDpi] = useState<number>(203);
  const [verMediaType, setVerMediaType] = useState<string>("thermal_direct");
  const [verBarcodeFormat, setVerBarcodeFormat] = useState<string>("CODE_128B_AND_QR");
  const [verDefaultCopies, setVerDefaultCopies] = useState<number>(1);
  const [cloneCode, setCloneCode] = useState<string>("");
  const [newTplCode, setNewTplCode] = useState<string>("");
  const [newTplType, setNewTplType] = useState<string>("item");
  const [newTplNameZh, setNewTplNameZh] = useState<string>("");
  const [newTplNameEn, setNewTplNameEn] = useState<string>("");

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [printMode, setPrintMode] = useState<"browser_pdf" | "local_bridge">("browser_pdf");
  const [protocol, setProtocol] = useState<string>("pdf");
  const [dpi, setDpi] = useState<number>(203);
  const [bridgeUrl, setBridgeUrl] = useState<string>("http://127.0.0.1:18765");
  const [whitelistPrinter, setWhitelistPrinter] = useState<string>("Thermal-Zebra-01");
  const [pairResult, setPairResult] = useState<Record<string, any> | null>(null);

  const [selectedJobId, setSelectedJobId] = useState<string>("");
  const [jobLabelType, setJobLabelType] = useState<string>("item");
  const [jobTargetsCsv, setJobTargetsCsv] = useState<string>("");
  const [jobDeviceId, setJobDeviceId] = useState<string>("");
  const [jobPrintMode, setJobPrintMode] = useState<"browser_pdf" | "local_bridge">("browser_pdf");
  const [jobCreateReprintReason, setJobCreateReprintReason] = useState<string>("");
  const [pendingBridgeDispatch, setPendingBridgeDispatch] = useState<{
    jobId: string;
    bridge_endpoint_url: string;
    ticket: Record<string, any>;
    signature: string;
    command_payload: string;
  } | null>(null);
  const [readbackCode, setReadbackCode] = useState<string>("");
  const [reprintReason, setReprintReason] = useState<string>("");
  const [voidReason, setVoidReason] = useState<string>("");

  const canManage = actor.roles.some((r) => ["super_admin", "warehouse_admin"].includes(r));

  const templatesLoad = useLoad(`/staff/admin/label-templates?tick=${refreshTick}`);
  const printersLoad = useLoad(`/staff/admin/printers?tick=${refreshTick}`);
  const jobsLoad = useLoad(`/staff/print-jobs?tick=${refreshTick}`);
  const detailLoad = useLoad(
    selectedTplId ? `/staff/admin/label-templates/${selectedTplId}?tick=${refreshTick}` : null,
  );
  const jobDetailLoad = useLoad(
    selectedJobId ? `/staff/print-jobs/${selectedJobId}?tick=${refreshTick}` : null,
  );

  const tplData = templatesLoad.data as { items: LabelTemplateRow[] } | null;
  const printersData = printersLoad.data as { items: PrinterDeviceRow[] } | null;
  const jobsData = jobsLoad.data as { items: PrintJobRow[] } | null;
  const detailData = detailLoad.data as { template: LabelTemplateRow; versions: TemplateVersionRow[] } | null;
  const jobDetailData = jobDetailLoad.data as {
    job: PrintJobRow & { pdf_url?: string; png_url?: string; command_payload?: string };
    items: PrintJobItemRow[];
  } | null;

  useEffect(() => {
    if (!selectedTplId && tplData?.items.length) {
      setSelectedTplId(tplData.items[0].id);
    }
  }, [selectedTplId, tplData]);

  useEffect(() => {
    const vers = detailData?.versions;
    if (!vers?.length) {
      setEditingVerId("");
      setBlocksDraft([]);
      return;
    }
    const targetVer = vers.find((v) => v.status === "draft") ?? vers[0];
    setEditingVerId(targetVer.id);
    setVerSizePreset(targetVer.size_preset ?? "standard_80x50");
    setVerWidthMm(Number(targetVer.width_mm ?? 80));
    setVerHeightMm(Number(targetVer.height_mm ?? 50));
    setVerDpi(Number(targetVer.dpi ?? 203));
    setVerMediaType(targetVer.media_type ?? "thermal_direct");
    setVerBarcodeFormat(targetVer.barcode_format ?? "CODE_128B_AND_QR");
    setVerDefaultCopies(Number(targetVer.default_copies ?? 1));
    setBlocksDraft(Array.isArray(targetVer.layout_blocks) ? targetVer.layout_blocks : []);
  }, [detailData]);

  useEffect(() => {
    if (!selectedDeviceId && printersData?.items.length) {
      const first = printersData.items[0];
      setSelectedDeviceId(first.device_id);
      setPrintMode(first.print_mode === "local_bridge" ? "local_bridge" : "browser_pdf");
      setProtocol(first.protocol ?? "pdf");
      setDpi(first.dpi ?? 203);
      setBridgeUrl(first.bridge_endpoint_url ?? "http://127.0.0.1:18765");
      setWhitelistPrinter(first.bridge_whitelist_printer_name ?? "Thermal-Zebra-01");
    }
  }, [selectedDeviceId, printersData]);

  const reload = () => setRefreshTick((n) => n + 1);

  const nudgeBlock = (idx: number, key: "x" | "y" | "w" | "h", delta: number) => {
    setBlocksDraft((prev) =>
      prev.map((b, i) => (i === idx ? { ...b, [key]: Math.max(0, Math.round((b[key] + delta) * 10) / 10) } : b)),
    );
  };

  const selectedVersion = detailData?.versions.find((v) => v.id === editingVerId);

  return (
    <section className="stack">
      <div className="panel">
        <div className="row between flexwrap">
          <div>
            <h1>内部标签模板、打印桥接与扫码回读中心</h1>
            <p className="muted">
              管理 7 类仓库内部热敏标签（严格区分于外部承运商面单）、受控 127.0.0.1 本地打印桥接配置、100% 实际尺寸 PDF 备用打印、失败仅重试与扫码回读核验。
            </p>
          </div>
          <div className="actions">
            <button type="button" className={tab === "templates" ? "button primary" : "button"} onClick={() => setTab("templates")}>
              1. 标签模板与排版 ({tplData?.items.length ?? 0})
            </button>
            <button type="button" className={tab === "printers" ? "button primary" : "button"} onClick={() => setTab("printers")}>
              2. 打印/扫码设备配置 ({printersData?.items.length ?? 0})
            </button>
            <button type="button" className={tab === "jobs" ? "button primary" : "button"} onClick={() => setTab("jobs")}>
              3. 打印队列与扫码回读 ({jobsData?.items.length ?? 0})
            </button>
          </div>
        </div>
        {notice && <StatusBanner tone={notice.tone} title={notice.tone === "success" ? "操作成功" : "操作提示"}>{notice.text}</StatusBanner>}
      </div>

      {tab === "templates" && (
        <div className="grid cols-2">
          <div className="panel stack">
            <h2>已配置内部标签模板（7 大业务品类）</h2>
            <table>
              <thead>
                <tr>
                  <th>编码 / 名称</th>
                  <th>类别</th>
                  <th>尺寸 / DPI</th>
                  <th>版本</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(tplData?.items ?? []).map((tpl) => (
                  <tr key={tpl.id}>
                    <td>
                      <strong>{tpl.template_code}</strong>
                      <div className="muted">{tpl.name_zh}</div>
                    </td>
                    <td>
                      <Tag tone="blue">{LABEL_TYPE_LABELS[tpl.label_type] ?? tpl.label_type}</Tag>
                    </td>
                    <td>
                      {tpl.width_mm ?? 80}×{tpl.height_mm ?? 50}mm / {tpl.dpi ?? 203}DPI
                    </td>
                    <td>v{tpl.active_version_no ?? 1}</td>
                    <td>
                      <button type="button" className="button" onClick={() => { setSelectedTplId(tpl.id); setTestPrintRes(null); }}>
                        编辑 / 预览
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {canManage && (
              <div className="panel stack" style={{ background: "#f8fafc" }}>
                <h3>新建内部标签模板</h3>
                <div className="row flexwrap">
                  <input placeholder="模板编码 (如 TPL-ITEM-02)" value={newTplCode} onChange={(e) => setNewTplCode(e.target.value)} />
                  <select value={newTplType} onChange={(e) => setNewTplType(e.target.value)}>
                    {Object.entries(LABEL_TYPE_LABELS).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                </div>
                <div className="row flexwrap">
                  <input placeholder="中文名称" value={newTplNameZh} onChange={(e) => setNewTplNameZh(e.target.value)} />
                  <input placeholder="English Name" value={newTplNameEn} onChange={(e) => setNewTplNameEn(e.target.value)} />
                </div>
                <Action
                  run={async () => {
                    const created = await request("/staff/admin/label-templates", "POST", {
                      template_code: newTplCode.trim(),
                      label_type: newTplType,
                      name_zh: newTplNameZh.trim() || newTplCode.trim(),
                      name_en: newTplNameEn.trim() || newTplCode.trim(),
                      layout_blocks: [
                        { id: "hdr", type: "text", field: "title", x: 2, y: 2, w: 54, h: 7, font_size: 10, bold: true },
                        { id: "qr", type: "qr", field: "qr_payload", x: 58, y: 2, w: 20, h: 20 },
                        { id: "bc", type: "barcode_128", field: "entity_code", x: 2, y: 25, w: 76, h: 16 },
                      ],
                    });
                    setNewTplCode("");
                    setNewTplNameZh("");
                    setNewTplNameEn("");
                    setSelectedTplId(created.template.id);
                    setNotice({ tone: "success", text: `已新建内部标签模板 ${created.template.template_code}。` });
                    reload();
                  }}
                >
                  创建草稿模板
                </Action>
              </div>
            )}
          </div>

          <div className="panel stack">
            <h2>可视化布局检查、测试打印与版本发布</h2>
            {!detailData ? (
              <p className="muted">选择左侧模板查看可视化块级排版、测试条码（TEST-* 禁止进入正式库务）及不可变历史版本。</p>
            ) : (
              <>
                <div className="row between flexwrap">
                  <div>
                    <strong>{detailData.template.template_code}</strong> · {detailData.template.name_zh}
                  </div>
                  <div className="actions">
                    <Action
                      run={async () => {
                        const res = await request(`/staff/admin/label-templates/${detailData.template.id}/test-print`, "POST", {
                          version_id: editingVerId || undefined,
                        });
                        setTestPrintRes(res);
                        setNotice({ tone: "success", text: `已生成测试标签 ${res.test_code}（仅测试，不可用于正式入库/扫码）。` });
                        reload();
                      }}
                    >
                      生成测试打印预览 (TEST-*)
                    </Action>
                    {canManage && selectedVersion?.status !== "draft" && (
                      <Action
                        run={async () => {
                          await request(`/staff/admin/label-templates/${detailData.template.id}/versions`, "POST", {
                            base_version_id: editingVerId || undefined,
                          });
                          setNotice({ tone: "success", text: "已基于当前版本创建可编辑草稿版本。" });
                          reload();
                        }}
                      >
                        新建草稿版本
                      </Action>
                    )}
                  </div>
                </div>

                <div className="panel stack" style={{ background: "#f8fafc" }}>
                  <div className="row between flexwrap">
                    <strong>
                      版本 v{selectedVersion?.version_no ?? 1} · 状态 <Tag tone={selectedVersion?.status === "published" ? "green" : "yellow"}>{selectedVersion?.status}</Tag>
                    </strong>
                    <span className="muted">
                      规格：{selectedVersion?.width_mm}×{selectedVersion?.height_mm}mm · 条码：{selectedVersion?.barcode_format}
                    </span>
                  </div>

                  {blocksDraft.map((blk, idx) => (
                    <div key={blk.id} className="row between flexwrap" style={{ padding: "6px 0", borderBottom: "1px solid #e2e8f0" }}>
                      <div>
                        <strong>{blk.id}</strong> ({blk.type} → <code>{blk.field}</code>) · X:{blk.x} Y:{blk.y} W:{blk.w} H:{blk.h}mm
                      </div>
                      {selectedVersion?.status === "draft" && canManage && (
                        <div className="actions">
                          <button type="button" className="button" onClick={() => nudgeBlock(idx, "x", -1)}>X-1</button>
                          <button type="button" className="button" onClick={() => nudgeBlock(idx, "x", 1)}>X+1</button>
                          <button type="button" className="button" onClick={() => nudgeBlock(idx, "y", -1)}>Y-1</button>
                          <button type="button" className="button" onClick={() => nudgeBlock(idx, "y", 1)}>Y+1</button>
                          <button type="button" className="button" onClick={() => nudgeBlock(idx, "w", 2)}>W+2</button>
                        </div>
                      )}
                    </div>
                  ))}

                  {selectedVersion?.status === "draft" && canManage && (
                    <div className="stack">
                      <div className="row flexwrap">
                        <label>
                          纸张预设
                          <select value={verSizePreset} onChange={(e) => setVerSizePreset(e.target.value)}>
                            <option value="compact_50x30">50×30mm</option>
                            <option value="standard_80x50">80×50mm</option>
                            <option value="shelf_100x60">100×60mm</option>
                            <option value="custom">自定义 (mm)</option>
                          </select>
                        </label>
                        <label>
                          宽(mm)
                          <input type="number" value={verWidthMm} onChange={(e) => setVerWidthMm(Number(e.target.value))} style={{ width: 72 }} />
                        </label>
                        <label>
                          高(mm)
                          <input type="number" value={verHeightMm} onChange={(e) => setVerHeightMm(Number(e.target.value))} style={{ width: 72 }} />
                        </label>
                        <label>
                          DPI
                          <select value={verDpi} onChange={(e) => setVerDpi(Number(e.target.value))}>
                            <option value={203}>203</option>
                            <option value={300}>300</option>
                            <option value={600}>600</option>
                          </select>
                        </label>
                        <label>
                          介质
                          <select value={verMediaType} onChange={(e) => setVerMediaType(e.target.value)}>
                            <option value="thermal_direct">热敏纸</option>
                            <option value="thermal_transfer">热转印</option>
                            <option value="pdf_sheet">PDF 纸张</option>
                          </select>
                        </label>
                        <label>
                          条码格式
                          <select value={verBarcodeFormat} onChange={(e) => setVerBarcodeFormat(e.target.value)}>
                            <option value="CODE_128B_AND_QR">Code-128B + QR</option>
                            <option value="CODE_128B">仅 Code-128B</option>
                            <option value="QR">仅 QR</option>
                          </select>
                        </label>
                        <label>
                          默认份数
                          <input type="number" min={1} max={20} value={verDefaultCopies} onChange={(e) => setVerDefaultCopies(Number(e.target.value))} style={{ width: 64 }} />
                        </label>
                      </div>
                      <div className="actions">
                        <Action
                          run={async () => {
                            await request(`/staff/admin/label-templates/versions/${selectedVersion.id}`, "PATCH", {
                              size_preset: verSizePreset,
                              width_mm: verWidthMm,
                              height_mm: verHeightMm,
                              dpi: verDpi,
                              media_type: verMediaType,
                              barcode_format: verBarcodeFormat,
                              default_copies: verDefaultCopies,
                              layout_blocks: blocksDraft,
                            });
                            setNotice({ tone: "success", text: "草稿布局与尺寸规格已校验并保存（禁止隐私字段与快递面单元素）。" });
                            reload();
                          }}
                        >
                          校验并保存草稿
                        </Action>
                        <Action
                          run={async () => {
                            await request(`/staff/admin/label-templates/versions/${selectedVersion.id}/publish`, "POST", {});
                            setNotice({ tone: "success", text: "新版本已发布并锁定为不可变历史快照。" });
                            reload();
                          }}
                        >
                          发布新版本
                        </Action>
                      </div>
                    </div>
                  )}

                  {selectedVersion?.status === "published" && canManage && (
                    <div className="actions">
                      <Action
                        run={async () => {
                          await request(`/staff/admin/label-templates/versions/${selectedVersion.id}/archive`, "POST", {});
                          setNotice({ tone: "success", text: `版本 v${selectedVersion.version_no} 已归档。` });
                          reload();
                        }}
                      >
                        归档此已发布版本
                      </Action>
                    </div>
                  )}

                  {canManage && (
                    <div className="row flexwrap">
                      <input
                        placeholder="新副本模板编码（如 TPL-ITEM-CN01）"
                        value={cloneCode}
                        onChange={(e) => setCloneCode(e.target.value)}
                      />
                      <Action
                        run={async () => {
                          await request(`/staff/admin/label-templates/${detailData.template.id}/clone`, "POST", {
                            template_code: cloneCode.trim(),
                          });
                          setCloneCode("");
                          setNotice({ tone: "success", text: "已复制生成新草稿模板。" });
                          reload();
                        }}
                      >
                        复制为新模板
                      </Action>
                    </div>
                  )}
                </div>

                {testPrintRes && (
                  <div className="panel stack">
                    <strong>测试打印结果：{testPrintRes.test_code}</strong>
                    <p className="muted">
                      {testPrintRes.production_blocked_note} · <a href={testPrintRes.pdf_url} target="_blank" rel="noreferrer">打开测试 PDF (100% 实际尺寸)</a>
                    </p>
                    <img src={testPrintRes.png_url} alt="测试条码预览" style={{ maxWidth: 320, border: "1px solid #cbd5e1", borderRadius: 6 }} />
                    {testPrintRes.zpl_preview && (
                      <details>
                        <summary>查看生成的 ZPL-II / TSPL2 预览指令</summary>
                        <pre style={{ fontSize: 11, overflowX: "auto" }}>{testPrintRes.zpl_preview}</pre>
                        {testPrintRes.tspl_preview && <pre style={{ fontSize: 11, overflowX: "auto" }}>{testPrintRes.tspl_preview}</pre>}
                      </details>
                    )}
                  </div>
                )}

                <div style={{ marginTop: 12 }}>
                  <BilingualEntityPanel
                    key={String(detailData.template.id)}
                    entityType="label_template"
                    entityId={String(detailData.template.id)}
                    entityLabel={`${String(detailData.template.template_code)} · ${String(detailData.template.name_zh ?? "")}`}
                    purposeCode="CMS_TEMPLATE_TRANSLATION_DRAFT"
                    actor={actor}
                    fields={[
                      {
                        field_key: "name",
                        label: "标签模板名称",
                        source_text: String(detailData.template.name_zh ?? ""),
                      },
                    ]}
                  />
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === "printers" && (
        <div className="grid cols-2">
          <div className="panel stack">
            <h2>仓库热敏打印机与扫码枪设备清单</h2>
            <p className="muted">浏览器无法直接静默调用本地热敏驱动。未配对或离线设备自动回退至浏览器 PDF 100% 实际尺寸打印（关闭自动缩放与页眉页脚）。</p>
            <table>
              <thead>
                <tr>
                  <th>设备编码 / 仓库</th>
                  <th>类型</th>
                  <th>批准 / 在线</th>
                  <th>打印模式</th>
                  <th>选择</th>
                </tr>
              </thead>
              <tbody>
                {(printersData?.items ?? []).map((dev) => (
                  <tr key={dev.device_id}>
                    <td>
                      <strong>{dev.device_code}</strong>
                      <div className="muted">{dev.warehouse_name_zh}</div>
                    </td>
                    <td>{dev.device_role}</td>
                    <td>
                      <Tag tone={dev.approval_status === "approved" ? "green" : "yellow"}>{dev.approval_status}</Tag>{" "}
                      <Tag tone={dev.online_status === "online" ? "green" : "gray"}>{dev.online_status}</Tag>
                    </td>
                    <td>
                      {dev.print_mode ?? "browser_pdf"} ({dev.protocol ?? "pdf"}) {dev.bridge_paired ? "· 已配对" : ""}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="button"
                        onClick={() => {
                          setSelectedDeviceId(dev.device_id);
                          setPrintMode(dev.print_mode === "local_bridge" ? "local_bridge" : "browser_pdf");
                          setProtocol(dev.protocol ?? "pdf");
                          setDpi(dev.dpi ?? 203);
                          setBridgeUrl(dev.bridge_endpoint_url ?? "http://127.0.0.1:18765");
                          setWhitelistPrinter(dev.bridge_whitelist_printer_name ?? "Thermal-Zebra-01");
                          setPairResult(null);
                        }}
                      >
                        配置
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="panel stack">
            <h2>设备打印协议与受控本地桥接配对</h2>
            {selectedDeviceId ? (
              <>
                <label>
                  打印通道模式
                  <select value={printMode} onChange={(e) => setPrintMode(e.target.value as "browser_pdf" | "local_bridge")}>
                    <option value="browser_pdf">浏览器 PDF 100% 实际尺寸打印（通用必备）</option>
                    <option value="local_bridge">受控本地打印桥接 127.0.0.1（一键直打）</option>
                  </select>
                </label>
                <label>
                  热敏协议 / 驱动
                  <select value={protocol} onChange={(e) => setProtocol(e.target.value)}>
                    <option value="pdf">PDF (Browser 100%)</option>
                    <option value="zpl">ZPL-II (Zebra / 203-300 DPI)</option>
                    <option value="tspl">TSPL2 (TSC / Gprinter)</option>
                    <option value="system_driver">System Driver (CUPS/Spool)</option>
                    <option value="unknown_unverified">Unknown / Unverified (待实机确认)</option>
                  </select>
                </label>
                <label>
                  分辨率 (DPI)
                  <select value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
                    <option value={203}>203 DPI</option>
                    <option value={300}>300 DPI</option>
                    <option value={600}>600 DPI</option>
                  </select>
                </label>
                <label>
                  本地打印桥接回环地址（仅限 127.0.0.1 / localhost）
                  <input value={bridgeUrl} onChange={(e) => setBridgeUrl(e.target.value)} />
                </label>
                <label>
                  桥接白名单系统打印机名称
                  <input value={whitelistPrinter} onChange={(e) => setWhitelistPrinter(e.target.value)} />
                </label>
                {canManage && (
                  <div className="actions">
                    <Action
                      run={async () => {
                        await request(`/staff/admin/printers/${selectedDeviceId}/config`, "PUT", {
                          print_mode: printMode,
                          protocol,
                          dpi,
                          bridge_endpoint_url: printMode === "local_bridge" ? bridgeUrl : null,
                          bridge_whitelist_printer_name: printMode === "local_bridge" ? whitelistPrinter : null,
                        });
                        setNotice({ tone: "success", text: "打印机设备配置已更新。" });
                        reload();
                      }}
                    >
                      保存设备配置
                    </Action>
                    <Action
                      run={async () => {
                        const res = await request(`/staff/admin/printers/${selectedDeviceId}/pair-bridge`, "POST", { ttl_minutes: 15 });
                        setPairResult(res);
                        setNotice({ tone: "success", text: "已签发短期配对凭证与 HMAC 密钥（仅展示一次）。" });
                        reload();
                      }}
                    >
                      签发本地桥接短期配对凭证
                    </Action>
                  </div>
                )}
                {pairResult && (
                  <div className="panel stack" style={{ background: "#f0fdf4" }}>
                    <strong>一次性桥接配置摘要（请填入本地 Bridge 环境变量）</strong>
                    <div className="code">QCW_PRINT_WHITELIST={pairResult.whitelisted_printer_name}</div>
                    <div className="code">QCW_PRINT_BRIDGE_SECRET={pairResult.hmac_secret}</div>
                    <div className="muted">配对令牌：{pairResult.pairing_token} · 过期：{pairResult.expires_at}</div>
                  </div>
                )}
              </>
            ) : (
              <p className="muted">暂无已登记的打印机/扫码枪设备，请先在设备中心完成批准登记。</p>
            )}
          </div>
        </div>
      )}

      {tab === "jobs" && (
        <div className="grid cols-2">
          <div className="panel stack">
            <h2>内部标签打印任务队列</h2>
            <table>
              <thead>
                <tr>
                  <th>任务单号 / 模式</th>
                  <th>类别</th>
                  <th>数量与状态</th>
                  <th>详情</th>
                </tr>
              </thead>
              <tbody>
                {(jobsData?.items ?? []).map((job) => (
                  <tr key={job.id}>
                    <td>
                      <strong>{job.job_no}</strong>
                      <div className="muted">
                        {job.effective_mode} {job.fallback_used ? "· 已回退PDF" : ""} {job.is_test ? "· TEST" : ""}
                      </div>
                    </td>
                    <td>{job.label_type}</td>
                    <td>
                      <Tag tone={job.status === "readback_verified" ? "green" : job.status.includes("failed") ? "red" : "blue"}>{job.status}</Tag>
                      <div className="muted">
                        {job.verified_items}/{job.total_items} 已回读 · 失败 {job.failed_items}
                      </div>
                    </td>
                    <td>
                      <button type="button" className="button" onClick={() => setSelectedJobId(job.id)}>
                        打开任务
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="panel stack" style={{ background: "#f8fafc" }}>
              <h3>发起新打印任务</h3>
              <div className="row flexwrap">
                <select value={jobLabelType} onChange={(e) => setJobLabelType(e.target.value)}>
                  {Object.entries(LABEL_TYPE_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
                <select value={jobPrintMode} onChange={(e) => setJobPrintMode(e.target.value as "browser_pdf" | "local_bridge")}>
                  <option value="browser_pdf">浏览器 PDF 100%</option>
                  <option value="local_bridge">受控本地桥接 127.0.0.1</option>
                </select>
                <select value={jobDeviceId} onChange={(e) => setJobDeviceId(e.target.value)}>
                  <option value="">默认 / 不指定设备</option>
                  {(printersData?.items ?? []).filter((d) => d.device_role === "printer").map((d) => (
                    <option key={d.device_id} value={d.device_id}>{d.device_code} ({d.online_status})</option>
                  ))}
                </select>
              </div>
              <input
                placeholder="目标 UUID 列表（多个用英文逗号分隔）"
                value={jobTargetsCsv}
                onChange={(e) => setJobTargetsCsv(e.target.value)}
              />
              <input
                placeholder="重打原因（仅重打已有编码时必填）"
                value={jobCreateReprintReason}
                onChange={(e) => setJobCreateReprintReason(e.target.value)}
              />
              <Action
                run={async () => {
                  const targetIds = jobTargetsCsv.split(",").map((s) => s.trim()).filter(Boolean);
                  const res = await request("/staff/print-jobs", "POST", {
                    label_type: jobLabelType,
                    target_ids: targetIds,
                    ...(jobDeviceId ? { device_id: jobDeviceId } : {}),
                    print_mode: jobPrintMode,
                    allow_fallback: true,
                    ...(jobCreateReprintReason.trim() ? { reprint_reason: jobCreateReprintReason.trim() } : {}),
                  });
                  setSelectedJobId(res.job.id);
                  if (res.bridge_dispatch) {
                    setPendingBridgeDispatch({ jobId: res.job.id, ...res.bridge_dispatch });
                  } else {
                    setPendingBridgeDispatch(null);
                  }
                  setNotice({ tone: "success", text: `打印任务 ${res.job.job_no} 已创建（${res.job.effective_mode}）。` });
                  reload();
                }}
              >
                生成打印任务
              </Action>
            </div>
          </div>

          <div className="panel stack">
            <h2>贴纸状态、失败仅重试、补打与扫码回读</h2>
            {!jobDetailData ? (
              <p className="muted">选择左侧打印任务查看每枚贴纸回读状态、PDF/ZPL/TSPL 指令与重打原因留痕。</p>
            ) : (
              <>
                <div className="row between flexwrap">
                  <div>
                    <strong>{jobDetailData.job.job_no}</strong> · {jobDetailData.job.status}
                  </div>
                  <div className="actions">
                    {jobDetailData.job.pdf_url && (
                      <a className="button" href={jobDetailData.job.pdf_url} target="_blank" rel="noreferrer">
                        打开 100% PDF
                      </a>
                    )}
                    {jobDetailData.job.failed_items > 0 && (
                      <Action
                        run={async () => {
                          const res = await request(`/staff/print-jobs/${jobDetailData.job.id}/retry-failed`, "POST", {});
                          if (res.bridge_dispatch) {
                            setPendingBridgeDispatch({ jobId: jobDetailData.job.id, ...res.bridge_dispatch });
                          }
                          setNotice({ tone: "success", text: "已仅针对失败贴纸重建下发指令，未重打成功贴纸。" });
                          reload();
                        }}
                      >
                        仅重试失败标签 ({jobDetailData.job.failed_items})
                      </Action>
                    )}
                    {pendingBridgeDispatch && pendingBridgeDispatch.jobId === jobDetailData.job.id && (
                      <Action
                        run={async () => {
                          const resp = await fetch(`${pendingBridgeDispatch.bridge_endpoint_url}/print`, {
                            method: "POST",
                            headers: {
                              "content-type": "application/json",
                              "x-qcw-bridge-signature": pendingBridgeDispatch.signature,
                            },
                            body: JSON.stringify({
                              ticket: pendingBridgeDispatch.ticket,
                              command_payload: pendingBridgeDispatch.command_payload,
                            }),
                          });
                          const ackItems = jobDetailData.items
                            .filter((it) => ["generated", "queued", "sent_to_device"].includes(it.status))
                            .map((it) => ({
                              job_item_id: it.id,
                              status: resp.ok ? "device_printed" : "failed",
                              ...(resp.ok ? {} : { error_code: `BRIDGE_${resp.status}`, error_message: "Local bridge dispatch failed" }),
                            }));
                          if (ackItems.length > 0) {
                            await request(`/staff/print-jobs/${jobDetailData.job.id}/bridge-ack`, "POST", {
                              nonce: pendingBridgeDispatch.ticket.nonce,
                              signature: pendingBridgeDispatch.signature,
                              items: ackItems,
                            });
                          }
                          setPendingBridgeDispatch(null);
                          setNotice({
                            tone: resp.ok ? "success" : "error",
                            text: resp.ok ? "本地桥接已打印，请扫码回读每枚贴纸。" : "本地桥接返回失败，可点击仅重试失败标签或改用 100% PDF。",
                          });
                          reload();
                        }}
                      >
                        发送到本地桥接 (127.0.0.1)
                      </Action>
                    )}
                    {["generated", "queued"].includes(jobDetailData.job.status) && (
                      <Action
                        run={async () => {
                          await request(`/staff/print-jobs/${jobDetailData.job.id}/cancel`, "POST", { reason: "操作员取消未执行任务" });
                          setNotice({ tone: "success", text: "已取消未执行的打印任务。" });
                          reload();
                        }}
                      >
                        取消未执行任务
                      </Action>
                    )}
                  </div>
                </div>

                <div className="row flexwrap">
                  <input
                    placeholder="扫码枪或手工录入贴纸条码回读..."
                    value={readbackCode}
                    onChange={(e) => setReadbackCode(e.target.value)}
                  />
                  <Action
                    run={async () => {
                      await request(`/staff/print-jobs/${jobDetailData.job.id}/readback`, "POST", {
                        scanned_code: readbackCode.trim(),
                      });
                      setReadbackCode("");
                      setNotice({ tone: "success", text: "贴纸扫码回读核验通过。" });
                      reload();
                    }}
                  >
                    提交扫码回读
                  </Action>
                </div>

                <div className="row flexwrap">
                  <input
                    placeholder="重打/作废原因（不改变原实物唯一编码）"
                    value={reprintReason}
                    onChange={(e) => setReprintReason(e.target.value)}
                  />
                  <Action
                    run={async () => {
                      await request(`/staff/print-jobs/${jobDetailData.job.id}/reprint`, "POST", {
                        reprint_reason: reprintReason.trim(),
                      });
                      setReprintReason("");
                      setNotice({ tone: "success", text: "已保留原实体编号作废旧贴纸并生成重打任务。" });
                      reload();
                    }}
                  >
                    申请整批重打
                  </Action>
                </div>

                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>实体编码 / 贴纸序列号</th>
                      <th>第几次</th>
                      <th>状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobDetailData.items.map((it) => (
                      <tr key={it.id}>
                        <td>{it.seq_no}</td>
                        <td>
                          <strong>{it.entity_code}</strong>
                          <div className="muted">{it.label_serial}</div>
                        </td>
                        <td>#{it.print_sequence_no} {it.is_reprint ? "(重打)" : ""}</td>
                        <td><Tag tone={it.status === "readback_verified" ? "green" : it.status === "failed" ? "red" : "blue"}>{it.status}</Tag></td>
                        <td>
                          {!["voided", "quarantined"].includes(it.status) && (
                            <div className="actions">
                              <Action
                                run={async () => {
                                  await request(`/staff/print-jobs/items/${it.id}/void`, "POST", {
                                    reason: voidReason.trim() || "破损或错贴作废",
                                    quarantine: false,
                                  });
                                  setNotice({ tone: "success", text: `已作废贴纸 ${it.label_serial}。` });
                                  reload();
                                }}
                              >
                                作废贴纸
                              </Action>
                              <Action
                                run={async () => {
                                  await request(`/staff/print-jobs/items/${it.id}/void`, "POST", {
                                    reason: voidReason.trim() || "误贴异常隔离",
                                    quarantine: true,
                                  });
                                  setNotice({ tone: "success", text: `已隔离异常贴纸 ${it.label_serial}。` });
                                  reload();
                                }}
                              >
                                异常隔离
                              </Action>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <input
                  placeholder="单枚作废说明（可选，默认“破损或错贴作废”）"
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                />
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
