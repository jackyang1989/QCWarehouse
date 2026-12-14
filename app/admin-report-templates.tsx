"use client";

import { useState } from "react";
import { BilingualEntityPanel } from "./bilingual-editor";
import { Action, ErrorBlock, Panel, request, Table, Tag, useLoad } from "./ui";
import type { Actor } from "../packages/core/common";

type Row = Record<string, any>;

const MANDATORY_SECTION_KEYS = new Set([
  "identification",
  "summary",
  "scope_and_uninspected",
  "comparison_matrix",
  "benchmark_reference",
  "item_measurements",
  "defects_d01",
  "photo_evidence",
  "exclusions_and_signoff",
]);

const KIND_LABELS: Record<string, string> = {
  product_inspection: "标准商品质检报告",
  sample_comparison: "多样品横向对比报告",
  golden_sample_matching: "确认样基准比对报告",
  measurement_supplement: "专项测量数据附表",
  reinspection_revision: "复检与修订报告",
};

const STATUS_TONE: Record<string, "green" | "yellow" | "blue" | "red" | "gray" | "outline"> = {
  published: "green",
  in_review: "blue",
  draft: "yellow",
  superseded: "gray",
  retired: "red",
};

const DISPLAY_CONDITIONS = [
  "always",
  "has_measurements",
  "has_tolerances",
  "has_defects",
  "has_photos",
  "has_videos",
  "has_packaging_module",
  "has_uninspected_items",
  "has_comparison_diffs",
  "has_benchmark",
  "is_revision",
] as const;

const PREVIEW_SCENARIOS = [
  { id: "standard_no_tolerance", label: "常规无公差/无视频/无包装模块（验证条件省略）" },
  { id: "large_batch_50_items", label: "大批量 50 件 + 长表分页 + 10 件在库未检" },
  { id: "with_tolerances_and_video", label: "含客户公差 + 包装模块 + 视频 + 确认样基准" },
  { id: "special_chars_and_missing_diff", label: "特殊字符转义 + 缺测差值（—）" },
] as const;

export function AdminReportTemplatesDesk({ actor }: { actor: Actor }) {
  const [kindFilter, setKindFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [banner, setBanner] = useState("");
  const [draftPage, setDraftPage] = useState<Row | null>(null);
  const [draftSections, setDraftSections] = useState<Row[] | null>(null);
  const [draftCopy, setDraftCopy] = useState<Row | null>(null);
  const [changeSummary, setChangeSummary] = useState("");

  const [previewLocale, setPreviewLocale] = useState<"en-US" | "zh-CN">("en-US");
  const [previewFormat, setPreviewFormat] = useState<"online_document" | "pdf">("online_document");
  const [previewScenario, setPreviewScenario] = useState<string>("standard_no_tolerance");
  const [previewResult, setPreviewResult] = useState<Row | null>(null);

  const q = new URLSearchParams();
  if (kindFilter) q.set("template_kind", kindFilter);
  const listLoad = useLoad(`/staff/admin/report-templates${q.toString() ? `?${q.toString()}` : ""}`);
  const detailLoad = useLoad(selectedId ? `/staff/admin/report-templates/${selectedId}` : null);

  const templates = ((listLoad.data as Row | undefined)?.templates as Row[] | undefined) ?? [];
  const detail = detailLoad.data as Row | undefined;
  const tpl = detail?.template as Row | undefined;
  const versions = ((detail?.versions as Row[] | undefined) ?? []);
  const latestVer = versions[0] as Row | undefined;

  const canManage = actor.roles.some((r) => r === "super_admin" || r === "template_admin" || r === "reviewer");
  const canPublish = actor.roles.some((r) => r === "super_admin" || r === "reviewer");

  const activePage: Row | null = draftPage ?? (latestVer?.page_config as Row | undefined) ?? null;
  const activeSections: Row[] = draftSections ?? (latestVer?.sections_config as Row[] | undefined) ?? [];
  const activeCopy: Row | null = draftCopy ?? (latestVer?.copy_bundle as Row | undefined) ?? null;

  function resetDrafts() {
    setDraftPage(null);
    setDraftSections(null);
    setDraftCopy(null);
    setChangeSummary("");
    setPreviewResult(null);
  }

  function reloadAll() {
    listLoad.reload();
    if (selectedId) detailLoad.reload();
  }

  function moveSection(index: number, delta: -1 | 1) {
    const next = [...activeSections];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setDraftSections(next);
  }

  function updateSection(index: number, patch: Row) {
    const next = activeSections.map((s, i) => (i === index ? { ...s, ...patch } : s));
    setDraftSections(next);
  }

  return (
    <div className="desk-stack">
      <Panel
        title="报告模板管理与同源 A4 渲染预览（PAGE-M24）"
        subtitle="管理五类专业质检报告模板（标准质检 / 横向对比 / 确认样比对 / 专项测量附表 / 复检修订）、A4 版式、条件显示区块、中英文双语固定文案、独立复核发布（SoD）与同源 HTML/PDF 预览。"
        badge={
          canManage ? (
            <Action
              sm
              primary
              run={async () => {
                const res = (await request("/staff/admin/report-templates/seed", "POST", {})) as Row;
                setBanner(`五类标准报告模板幂等初始化完成（草稿状态）：新增 ${String(res.created ?? 0)} 套，保留既有 ${String(res.existing ?? 0)} 套。请由独立复核人提交并发布生效。`);
                reloadAll();
              }}
            >
              初始化五类专业报告模板
            </Action>
          ) : null
        }
      >
        {listLoad.error && <ErrorBlock error={listLoad.error} />}
        {detailLoad.error && <ErrorBlock error={detailLoad.error} />}
        {banner && (
          <div className="notice" style={{ marginBottom: 12 }}>
            {banner}
          </div>
        )}

        <div className="inline-form" style={{ marginBottom: 12 }}>
          <label>
            <span>按报告模板类型筛选</span>
            <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
              <option value="">全部五类模板</option>
              {Object.entries(KIND_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label} ({k})
                </option>
              ))}
            </select>
          </label>
        </div>

        <Table
          headers={["模板编码", "类型", "中 / 英文名称", "当前生效发布版本", "版本数", "操作"]}
          rows={templates.map((t) => [
            <span key="code" className="code">{String(t.template_code)}</span>,
            <span key="kind" className="small">{KIND_LABELS[String(t.template_kind)] ?? String(t.template_kind)}</span>,
            <div key="name" className="cell-stack">
              <strong>{String(t.name_zh)}</strong>
              <small className="muted">{String(t.name_en)}</small>
            </div>,
            <div key="ver" className="cell-stack">
              {t.active_semantic_version ? (
                <>
                  <Tag tone="green">{String(t.active_semantic_version)}</Tag>
                  <small className="muted code">{String(t.active_config_hash ?? "").slice(0, 12)}</small>
                </>
              ) : (
                <Tag tone="yellow">尚未发布</Tag>
              )}
            </div>,
            <span key="cnt" className="small">{String(t.version_count ?? 0)} 版</span>,
            <button
              key="open"
              type="button"
              className={`button sm${selectedId === t.id ? " primary" : ""}`}
              onClick={() => {
                setSelectedId(String(t.id));
                resetDrafts();
              }}
            >
              配置与预览
            </button>,
          ])}
          empty="暂无报告模板，请点击右上角「初始化五类专业报告模板」。"
        />
      </Panel>

      {selectedId && tpl && latestVer && activePage && activeCopy && (
        <>
          <Panel
            title={`可视化版式与区块配置：${String(tpl.name_zh)} (${String(tpl.template_code)})`}
            subtitle="修改 A4 页面参数、章节排序与条件显示规则、双语固定文案后，保存为草稿并提交独立复核发布；历史已发布报告永久锁定旧版本。"
            badge={
              canManage ? (
                <div className="actions">
                  <Action
                    sm
                    primary
                    run={async () => {
                      await request(`/staff/admin/report-templates/${tpl.id}/versions`, "POST", {
                        page_config: activePage,
                        sections_config: activeSections,
                        copy_bundle: activeCopy,
                        change_summary: changeSummary.trim() || "Updated via PAGE-M24 visual editor",
                      });
                      setBanner("已保存为模板草稿版本（未影响线上已发布版本与历史报告）。");
                      resetDrafts();
                      reloadAll();
                    }}
                  >
                    保存为草稿版本
                  </Action>
                  {(draftPage || draftSections || draftCopy) && (
                    <button type="button" className="button sm" onClick={resetDrafts}>
                      重置未保存修改
                    </button>
                  )}
                </div>
              ) : null
            }
          >
            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>1. A4 页面与品牌视觉参数</strong>
              <div className="inline-form" style={{ marginTop: 8 }}>
                <label>
                  <span>纸张方向</span>
                  <select
                    value={String(activePage.orientation ?? "portrait")}
                    onChange={(e) => setDraftPage({ ...activePage, orientation: e.target.value })}
                  >
                    <option value="portrait">A4 竖版 (portrait)</option>
                    <option value="landscape">A4 横版 (landscape)</option>
                  </select>
                </label>
                <label>
                  <span>主品牌色</span>
                  <input
                    value={String(activePage.brand_primary_hex ?? "#0F2942")}
                    onChange={(e) => setDraftPage({ ...activePage, brand_primary_hex: e.target.value })}
                  />
                </label>
                <label>
                  <span>强调色</span>
                  <input
                    value={String(activePage.brand_accent_hex ?? "#0E7490")}
                    onChange={(e) => setDraftPage({ ...activePage, brand_accent_hex: e.target.value })}
                  />
                </label>
                <label>
                  <span>照片网格列数</span>
                  <select
                    value={String(activePage.photo_columns ?? 2)}
                    onChange={(e) => setDraftPage({ ...activePage, photo_columns: Number(e.target.value) })}
                  >
                    <option value="1">1 列</option>
                    <option value="2">2 列</option>
                    <option value="3">3 列</option>
                    <option value="4">4 列</option>
                  </select>
                </label>
                <label>
                  <span>水印文本（可选）</span>
                  <input
                    value={String(activePage.watermark_text ?? "")}
                    placeholder="如 CONFIDENTIAL / 仅限委托方查阅"
                    onChange={(e) => setDraftPage({ ...activePage, watermark_text: e.target.value || null })}
                  />
                </label>
                <label>
                  <span>变更摘要</span>
                  <input
                    value={changeSummary}
                    placeholder="本次草稿调整说明"
                    onChange={(e) => setChangeSummary(e.target.value)}
                  />
                </label>
              </div>
            </div>

            <div className="card-soft" style={{ marginBottom: 14 }}>
              <strong>2. 报告章节顺序与条件渲染规则（§47.2）</strong>
              <Table
                headers={["顺序", "区块键", "中文标题", "英文标题", "条件显示规则", "启用"]}
                rows={activeSections.map((sec, idx) => [
                  <div key="ord" className="actions">
                    <button type="button" className="button sm" onClick={() => moveSection(idx, -1)}>
                      ↑
                    </button>
                    <button type="button" className="button sm" onClick={() => moveSection(idx, 1)}>
                      ↓
                    </button>
                  </div>,
                  <span key="key" className="code">
                    {String(sec.key)}
                    {MANDATORY_SECTION_KEYS.has(String(sec.key)) && (
                      <span style={{ marginLeft: 6 }}>
                        <Tag tone="outline">强制保护章节</Tag>
                      </span>
                    )}
                  </span>,
                  <input
                    key="zh"
                    value={String(sec.title_zh ?? "")}
                    onChange={(e) => updateSection(idx, { title_zh: e.target.value })}
                  />,
                  <input
                    key="en"
                    value={String(sec.title_en ?? "")}
                    onChange={(e) => updateSection(idx, { title_en: e.target.value })}
                  />,
                  <select
                    key="cond"
                    value={String(sec.display_condition ?? "always")}
                    disabled={["identification", "summary", "exclusions_and_signoff"].includes(String(sec.key))}
                    onChange={(e) => updateSection(idx, { display_condition: e.target.value })}
                  >
                    {DISPLAY_CONDITIONS.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>,
                  <input
                    key="enab"
                    type="checkbox"
                    checked={Boolean(sec.enabled)}
                    disabled={MANDATORY_SECTION_KEYS.has(String(sec.key))}
                    onChange={(e) => updateSection(idx, { enabled: e.target.checked })}
                  />,
                ])}
              />
            </div>

            <div className="card-soft">
              <strong>3. 中英文固定文案（双语独立配置）</strong>
              <div className="inline-form" style={{ marginTop: 8 }}>
                <label>
                  <span>英文报告主标题 (en-US)</span>
                  <input
                    value={String(activeCopy["en-US"]?.report_title ?? "")}
                    onChange={(e) =>
                      setDraftCopy({
                        ...activeCopy,
                        "en-US": { ...(activeCopy["en-US"] ?? {}), report_title: e.target.value },
                      })
                    }
                  />
                </label>
                <label>
                  <span>中文报告主标题 (zh-CN)</span>
                  <input
                    value={String(activeCopy["zh-CN"]?.report_title ?? "")}
                    onChange={(e) =>
                      setDraftCopy({
                        ...activeCopy,
                        "zh-CN": { ...(activeCopy["zh-CN"] ?? {}), report_title: e.target.value },
                      })
                    }
                  />
                </label>
              </div>
            </div>

            {String(activeCopy["zh-CN"]?.report_title || tpl.name_zh || "").trim() && (
              <div style={{ marginTop: 14 }}>
                <BilingualEntityPanel
                  key={String(latestVer.id)}
                  entityType="report_template_version"
                  entityId={String(latestVer.id)}
                  entityLabel={`${String(tpl.name_zh ?? tpl.code)} · v${latestVer.version_no}`}
                  purposeCode="REPORT_TEXT_LOCALIZE"
                  actor={actor}
                  fields={[
                    {
                      field_key: "report_title",
                      label: "报告主标题",
                      source_text: String(activeCopy["zh-CN"]?.report_title || tpl.name_zh || ""),
                    },
                    ...(activeCopy["zh-CN"]?.disclaimer
                      ? [
                          {
                            field_key: "disclaimer",
                            label: "免责声明",
                            source_text: String(activeCopy["zh-CN"].disclaimer),
                          },
                        ]
                      : []),
                  ]}
                />
              </div>
            )}
          </Panel>

          <Panel
            title="版本历史、独立复核发布（SoD）与同源 HTML / PDF 实时预览"
            subtitle="同源文档模型（source_document_hash）同时驱动在线网页与 A4 分页 PDF，确保条件显示与内容完全一致。"
          >
            <div className="card-soft" style={{ marginBottom: 14 }}>
              <div className="inline-form">
                <label>
                  <span>预览语言</span>
                  <select value={previewLocale} onChange={(e) => setPreviewLocale(e.target.value as "en-US" | "zh-CN")}>
                    <option value="en-US">English (en-US)</option>
                    <option value="zh-CN">简体中文 (zh-CN)</option>
                  </select>
                </label>
                <label>
                  <span>输出载体</span>
                  <select value={previewFormat} onChange={(e) => setPreviewFormat(e.target.value as "online_document" | "pdf")}>
                    <option value="online_document">在线 HTML 报告</option>
                    <option value="pdf">A4 分页 PDF</option>
                  </select>
                </label>
                <label>
                  <span>内置压测与边界场景</span>
                  <select value={previewScenario} onChange={(e) => setPreviewScenario(e.target.value)}>
                    {PREVIEW_SCENARIOS.map((sc) => (
                      <option key={sc.id} value={sc.id}>
                        {sc.label}
                      </option>
                    ))}
                  </select>
                </label>
                <Action
                  sm
                  primary
                  run={async () => {
                    const res = (await request(`/staff/admin/report-templates/versions/${latestVer.id}/preview`, "POST", {
                      locale: previewLocale,
                      artifact_kind: previewFormat,
                      scenario: previewScenario,
                    })) as Row;
                    setPreviewResult(res);
                  }}
                >
                  渲染最新草稿/生效版预览
                </Action>
              </div>

              {previewResult && (
                <div style={{ marginTop: 12 }}>
                  <div className="small" style={{ marginBottom: 8 }}>
                    <strong>同源文档哈希：</strong>
                    <code>{String(previewResult.source_document_hash)}</code> ·{" "}
                    <strong>产物 SHA-256：</strong>
                    <code>{String(previewResult.output_sha256).slice(0, 20)}…</code> ·{" "}
                    <strong>页数：</strong>
                    {String(previewResult.page_count)} 页 ·{" "}
                    <strong>字节数：</strong>
                    {String(previewResult.byte_length)} B
                  </div>
                  <div className="small muted" style={{ marginBottom: 8 }}>
                    已显示区块：{(previewResult.conditional_sections_included ?? []).join(", ") || "—"} | 条件省略区块：
                    {(previewResult.conditional_sections_omitted ?? []).join(", ") || "无"}
                  </div>
                  {previewResult.html && (
                    <iframe
                      title="Report HTML Preview"
                      sandbox=""
                      srcDoc={String(previewResult.html)}
                      style={{ width: "100%", height: 420, border: "1px solid #cbd5e1", borderRadius: 6, background: "#fff" }}
                    />
                  )}
                  {previewResult.pdf_base64 && (
                    <div className="notice">
                      已生成真实 A4 PDF（{String(previewResult.page_count)} 页，{String(previewResult.byte_length)} 字节）。{" "}
                      <a
                        href={`data:application/pdf;base64,${String(previewResult.pdf_base64)}`}
                        download={`${String(tpl.template_code)}-${previewLocale}-${previewScenario}.pdf`}
                      >
                        下载预览 PDF
                      </a>
                    </div>
                  )}
                </div>
              )}
            </div>

            <Table
              headers={["版本号", "语义版本", "状态", "配置哈希", "作者 / 复核人", "操作"]}
              rows={versions.map((v) => {
                const isAuthor = v.created_by === actor.id || v.submitted_by === actor.id;
                return [
                  <span key="v" className="code">v{String(v.version_no)}</span>,
                  <span key="sv" className="code">{String(v.semantic_version)}</span>,
                  <Tag key="st" tone={STATUS_TONE[String(v.status)] ?? "gray"}>{String(v.status)}</Tag>,
                  <code key="h" className="code">{String(v.config_hash ?? "").slice(0, 14)}…</code>,
                  <span key="u" className="small muted">
                    {String(v.created_by_name ?? "—")} / {String(v.reviewed_by_name ?? "待独立复核")}
                  </span>,
                  <div key="op" className="actions">
                    {canManage && v.status === "draft" && (
                      <Action
                        sm
                        run={async () => {
                          await request(`/staff/admin/report-templates/versions/${v.id}/submit`, "POST", {});
                          setBanner(`版本 v${String(v.version_no)} 已提交独立复核。`);
                          reloadAll();
                        }}
                      >
                        提交复核
                      </Action>
                    )}
                    {canPublish && v.status === "in_review" && !isAuthor && (
                      <Action
                        sm
                        primary
                        run={async () => {
                          await request(`/staff/admin/report-templates/versions/${v.id}/publish`, "POST", {});
                          setBanner(`版本 v${String(v.version_no)} 已独立复核发布并生效。`);
                          reloadAll();
                        }}
                      >
                        独立复核发布
                      </Action>
                    )}
                    {canManage && (v.status === "published" || v.status === "superseded") && (
                      <Action
                        sm
                        run={async () => {
                          await request(`/staff/admin/report-templates/${tpl.id}/rollback`, "POST", {
                            target_version_id: v.id,
                          });
                          setBanner(`已基于历史版本 v${String(v.version_no)} 生成回滚草稿。`);
                          reloadAll();
                        }}
                      >
                        回滚为新草稿
                      </Action>
                    )}
                  </div>,
                ];
              })}
              empty="暂无模板版本记录"
            />
          </Panel>
        </>
      )}
    </div>
  );
}
