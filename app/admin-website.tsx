"use client";

import { useState } from "react";
import { PublicReportDesk } from "./public-report-desk";
import { Action, ErrorBlock, Field, Form, Panel, request, Select, Table, Tag, text, useLoad } from "./ui";
import type { Actor } from "../packages/core/common";
import { useLocale } from "./i18n-client";

type Row = Record<string, any>;

const STATUS_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  published: "green",
  in_review: "blue",
  draft: "yellow",
  archived: "gray",
};

const MEDIA_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  owned: "green",
  licensed: "blue",
  synthetic_demo: "yellow",
  authorized_redacted: "blue",
  revoked: "red",
};

function TextControl({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <label>
      {label}
      <input type="text" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function SelectControl({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([val, lbl]) => (
          <option key={val} value={val}>
            {lbl}
          </option>
        ))}
      </select>
    </label>
  );
}

export function AdminWebsiteDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const copy = (en:string,zh:string) => locale==="zh-CN"?zh:en;
  const [tab, setTab] = useState<"pages" | "media" | "seo" | "funnel" | "examples">("pages");
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [draftState, setDraftState] = useState<Row | null>(null);
  const [previewData, setPreviewData] = useState<Row | null>(null);
  const [previewViewport, setPreviewViewport] = useState<"desktop" | "mobile">("desktop");
  const [diffResult, setDiffResult] = useState<Row | null>(null);
  const [diffFrom, setDiffFrom] = useState("1");
  const [diffTo, setDiffTo] = useState("1");
  const [funnelDays, setFunnelDays] = useState(30);
  const [banner, setBanner] = useState("");
  const [actionError, setActionError] = useState("");

  const overviewLoad = useLoad("/staff/admin/website/overview");
  const pq = new URLSearchParams();
  if (statusFilter) pq.set("status", statusFilter);
  const pagesLoad = useLoad(`/staff/admin/website/pages?${pq.toString()}`);
  const detailLoad = useLoad(selectedPageId ? `/staff/admin/website/pages/${selectedPageId}` : null);
  const mediaLoad = useLoad(tab === "media" ? "/staff/admin/website/media" : null);
  const seoLoad = useLoad(tab === "seo" ? "/staff/admin/website/seo-audit" : null);
  const funnelLoad = useLoad(tab === "funnel" ? `/staff/admin/website/funnel?days=${funnelDays}` : null);

  const canEdit = actor.roles.some((r) => r === "super_admin" || r === "template_admin" || r === "reviewer");
  const canPublish = actor.roles.some((r) => r === "super_admin" || r === "reviewer");

  const overview = overviewLoad.data as Row | undefined;
  const pages = ((pagesLoad.data as Row | undefined)?.pages as Row[] | undefined) ?? [];
  const detail = detailLoad.data as Row | undefined;
  const page = detail?.page as Row | undefined;
  const versions = (detail?.versions as Row[] | undefined) ?? [];
  const translations = (detail?.translations as Row[] | undefined) ?? [];
  const mediaOptions = (detail?.media_assets as Row[] | undefined) ?? [];
  const mediaAssets = ((mediaLoad.data as Row | undefined)?.assets as Row[] | undefined) ?? [];
  const seoAudit = seoLoad.data as Row | undefined;
  const funnel = funnelLoad.data as Row | undefined;

  function openPage(id: string) {
    setSelectedPageId(id);
    setDraftState(null);
    setPreviewData(null);
    setDiffResult(null);
    setBanner("");
    setActionError("");
  }

  function currentDraft(p: Row) {
    if (draftState && draftState.id === p.id) return draftState;
    return {
      id: p.id,
      indexable: Boolean(p.indexable),
      nav_group: String(p.nav_group ?? "none"),
      nav_order: Number(p.nav_order ?? 100),
      nav_label_zh: String(p.nav_label_zh ?? ""),
      nav_label_en: String(p.nav_label_en ?? ""),
      seo_title_zh: String(p.seo_title_zh ?? ""),
      seo_title_en: String(p.seo_title_en ?? ""),
      seo_description_zh: String(p.seo_description_zh ?? ""),
      seo_description_en: String(p.seo_description_en ?? ""),
      og_image_asset_id: (p.og_image_asset_id as string | null) ?? null,
      blocks: Array.isArray(p.draft_blocks) ? p.draft_blocks : [],
      structured_refs: p.structured_refs ?? {},
    };
  }

  function refreshAll() {
    overviewLoad.reload();
    pagesLoad.reload();
    if (selectedPageId) detailLoad.reload();
    if (tab === "media") mediaLoad.reload();
    if (tab === "seo") seoLoad.reload();
    if (tab === "funnel") funnelLoad.reload();
  }

  async function saveDraft(p: Row, applyApproved = false) {
    setActionError("");
    const d = currentDraft(p);
    const saved = await request(`/staff/admin/website/pages/${p.id}/draft`, "PUT", {
      expected_revision: Number(p.draft_revision),
      indexable: Boolean(d.indexable),
      nav_group: d.nav_group,
      nav_order: Number(d.nav_order),
      nav_label_zh: d.nav_label_zh,
      nav_label_en: d.nav_label_en,
      seo_title_zh: d.seo_title_zh,
      seo_title_en: d.seo_title_en,
      seo_description_zh: d.seo_description_zh,
      seo_description_en: d.seo_description_en,
      og_image_asset_id: d.og_image_asset_id || null,
      blocks: d.blocks,
      structured_refs: d.structured_refs,
      apply_approved_translations:applyApproved,
    }) as Row;
    setDraftState(null);
    const done = applyApproved
      ? copy(`Draft saved. Applied ${saved.approved_translations_applied} approved translations.`,`草稿已保存，已使用 ${saved.approved_translations_applied} 项批准译文。`)
      : copy("Draft saved.","草稿已保存。");
    setBanner(done);
    refreshAll();
    try {
      const translation = await request(`/staff/admin/website/pages/${p.id}/translate`,"POST",{
        mode:"auto_missing",expected_revision:Number(saved.page.draft_revision),
      }) as Row;
      if (translation.eligible>0) {
        const info = translation.queued
          ? copy("Missing translations were queued for review.","缺失译文已排队，生成后待复核。")
          : translation.manual_fallback
            ? copy("Automatic translation is unavailable; manual translation is still available.","自动翻译暂不可用，可继续手工填写。")
            : copy("Check the translation workspace for ready or pending fields.","请在译文工作台查看已准备或待处理字段。");
        setBanner(`${done} ${info}`);
        detailLoad.reload();
      }
    } catch {
      setBanner(`${done} ${copy("Translation could not be checked. Save again to retry without overwriting reviewed copy.","未能检查缺失译文。可再次保存重试，已复核译文不会被覆盖。")}`);
    }
  }

  async function runPreview(p: Row, viewport: "desktop" | "mobile") {
    setActionError("");
    setPreviewViewport(viewport);
    const issued = (await request(`/staff/admin/website/pages/${p.id}/preview-token`, "POST", {
      viewport,
      service_state_sim: "live",
    })) as Row;
    const loaded = (await request(`/staff/admin/website/preview/${issued.token}`)) as Row;
    setPreviewData(loaded);
    setBanner(`已生成 ${viewport} 草稿预览（noindex · 受权访问 · 带草稿水印）。`);
  }

  async function requestTranslation(p: Row) {
    setActionError("");
    await request(`/staff/admin/website/pages/${p.id}/translate`, "POST", {
      mode: "whole_form",
      source_locale: "zh-CN",
      target_locale: "en-US",
    });
    setBanner(`已向动态翻译工作流（cms_page）发送 ${p.slug} 双语翻译任务。`);
    detailLoad.reload();
  }

  return (
    <div className="stack">
      <Panel
        title="官网内容、SEO 与发布治理中心（Website & Content CMS）"
        subtitle="结构化双语页面编辑 · 受控价格/条款/联系引用 · 非作者审批/发布/回滚 · 公开示例媒体授权 · SEO 与脱敏漏斗"
        badge={
          <Action
            run={async () => {
              const res = (await request("/staff/admin/website/seed-init", "POST", {})) as Row;
              setBanner(`已校验并补齐默认官网页面（新增页面 ${res.seeded_pages ?? 0}，新增媒体 ${res.seeded_media ?? 0}）。`);
              refreshAll();
            }}
          >
            初始化默认官网内容
          </Action>
        }
      >
        <div className="kpi-row">
          <div className="kpi-card">
            <span className="muted small">已发布页面</span>
            <strong>{overview?.page_counts?.published ?? 0}</strong>
          </div>
          <div className="kpi-card">
            <span className="muted small">待审核页面</span>
            <strong>{overview?.page_counts?.in_review ?? 0}</strong>
          </div>
          <div className="kpi-card">
            <span className="muted small">公开媒体资产</span>
            <strong>
              {(overview?.media_counts?.owned ?? 0) +
                (overview?.media_counts?.synthetic_demo ?? 0) +
                (overview?.media_counts?.licensed ?? 0) +
                (overview?.media_counts?.authorized_redacted ?? 0)}
            </strong>
          </div>
          <div className="kpi-card">
            <span className="muted small">脱敏漏斗事件</span>
            <strong>{overview?.funnel_event_total ?? 0}</strong>
          </div>
        </div>

        <div className="row flexwrap" style={{ gap: 8, marginTop: 12 }}>
          <button type="button" className={`button${tab === "pages" ? " primary" : ""}`} onClick={() => setTab("pages")}>
            页面内容与发布流
          </button>
          <button type="button" className={`button${tab === "media" ? " primary" : ""}`} onClick={() => setTab("media")}>
            {copy("Public media rights","公开媒体与图片授权")}
          </button>
          <button type="button" className={`button${tab === "examples" ? " primary" : ""}`} onClick={() => setTab("examples")}>
            {copy("Report examples","示例报告与撤销")}
          </button>
          <button type="button" className={`button${tab === "seo" ? " primary" : ""}`} onClick={() => setTab("seo")}>
            SEO 与索引健康检查
          </button>
          <button type="button" className={`button${tab === "funnel" ? " primary" : ""}`} onClick={() => setTab("funnel")}>
            获客转化漏斗（零 PII）
          </button>
        </div>

        {banner && <div className="notice" style={{ marginTop: 10 }}>{banner}</div>}
        {actionError && <ErrorBlock error={actionError} />}
      </Panel>

      {tab === "pages" && (
        <div className="grid two">
          <Panel
            title="公开页面清单"
            badge={
              <SelectControl
                label="状态筛选"
                value={statusFilter}
                onChange={setStatusFilter}
                options={[
                  ["", "全部状态"],
                  ["published", "published"],
                  ["in_review", "in_review"],
                  ["draft", "draft"],
                  ["archived", "archived"],
                ]}
              />
            }
          >
            {pagesLoad.error && <ErrorBlock error={pagesLoad.error} />}
            <Table
              headers={["Slug", "类型", "状态", "线上版本", "SEO标题(EN)", "操作"]}
              empty="暂无页面"
              rows={pages.map((r) => [
                <code className="code" key="slug">{r.slug}</code>,
                String(r.page_kind ?? ""),
                <Tag key="st" tone={STATUS_TONE[String(r.status)] ?? "gray"}>{r.status}</Tag>,
                r.active_version ? `v${r.active_version}` : "未发布",
                String(r.seo_title_en ?? "").slice(0, 40),
                <button key="open" type="button" className="button sm" onClick={() => openPage(String(r.id))}>
                  编辑 / 审核
                </button>,
              ])}
            />
          </Panel>

          <Panel
            title={page ? `编辑页面：${page.slug}` : "页面工作区"}
            subtitle={page ? `Draft r${page.draft_revision} · Active v${page.active_version ?? "-"}` : "从左侧选择任意官网页面"}
          >
            {detailLoad.error && <ErrorBlock error={detailLoad.error} />}
            {page && (() => {
              const d = currentDraft(page);
              return (
                <div className="stack">
                  <div className="row flexwrap" style={{ gap: 8 }}>
                    <Tag tone={STATUS_TONE[String(page.status)] ?? "gray"}>{page.status}</Tag>
                    <Tag tone={page.indexable ? "green" : "gray"}>{page.indexable ? "indexable" : "noindex"}</Tag>
                    <span className="muted small">导航组：{page.nav_group} (#{page.nav_order})</span>
                  </div>

                  <div className="grid two">
                    <TextControl
                      label="英文导航标题"
                      value={d.nav_label_en}
                      onChange={(v) => setDraftState({ ...d, nav_label_en: v })}
                    />
                    <TextControl
                      label="中文导航标题"
                      value={d.nav_label_zh}
                      onChange={(v) => setDraftState({ ...d, nav_label_zh: v })}
                    />
                    <TextControl
                      label="SEO Title (EN)"
                      value={d.seo_title_en}
                      onChange={(v) => setDraftState({ ...d, seo_title_en: v })}
                    />
                    <TextControl
                      label="SEO Title (ZH)"
                      value={d.seo_title_zh}
                      onChange={(v) => setDraftState({ ...d, seo_title_zh: v })}
                    />
                    <TextControl
                      label="SEO Description (EN)"
                      value={d.seo_description_en}
                      onChange={(v) => setDraftState({ ...d, seo_description_en: v })}
                    />
                    <TextControl
                      label="SEO Description (ZH)"
                      value={d.seo_description_zh}
                      onChange={(v) => setDraftState({ ...d, seo_description_zh: v })}
                    />
                    <SelectControl
                      label="导航分组"
                      value={d.nav_group}
                      onChange={(v) => setDraftState({ ...d, nav_group: v })}
                      options={[
                        ["header", "header"],
                        ["footer_services", "footer_services"],
                        ["footer_company", "footer_company"],
                        ["footer_legal", "footer_legal"],
                        ["none", "none"],
                      ]}
                    />
                    <SelectControl
                      label="OG 分享封面图（公开媒体）"
                      value={d.og_image_asset_id ?? ""}
                      onChange={(v) => setDraftState({ ...d, og_image_asset_id: v || null })}
                      options={[
                        ["", "默认封面"],
                        ...mediaOptions
                          .filter((m) => m.license_status !== "revoked")
                          .map((m) => [String(m.id), `${m.asset_key} (${m.license_status})`] as [string, string]),
                      ]}
                    />
                  </div>

                  <div className="notice small">
                    <strong>受控引用绑定：</strong>{" "}
                    <code className="code">{JSON.stringify(d.structured_refs ?? {})}</code>
                    （禁止人工覆盖定价或 SLA 时效）
                  </div>

                  {(d.blocks as Row[]).map((blk, idx) => (
                    <div key={blk.block_id} className="panel" style={{ padding: 12 }}>
                      <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                        <strong>区块 {blk.block_id} ({blk.block_type})</strong>
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={blk.enabled !== false}
                            onChange={(e) => {
                              const next = [...d.blocks];
                              next[idx] = { ...blk, enabled: e.target.checked };
                              setDraftState({ ...d, blocks: next });
                            }}
                          />
                          <span>启用</span>
                        </label>
                      </div>
                      <div className="grid two">
                        <TextControl
                          label="中文标题"
                          value={String(blk.heading_zh ?? "")}
                          onChange={(v) => {
                            const next = [...d.blocks];
                            next[idx] = { ...blk, heading_zh: v };
                            setDraftState({ ...d, blocks: next });
                          }}
                        />
                        <TextControl
                          label="英文标题"
                          value={String(blk.heading_en ?? "")}
                          onChange={(v) => {
                            const next = [...d.blocks];
                            next[idx] = { ...blk, heading_en: v };
                            setDraftState({ ...d, blocks: next });
                          }}
                        />
                        <TextControl
                          label="中文正文"
                          value={String(blk.body_zh ?? "")}
                          onChange={(v) => {
                            const next = [...d.blocks];
                            next[idx] = { ...blk, body_zh: v };
                            setDraftState({ ...d, blocks: next });
                          }}
                        />
                        <TextControl
                          label="英文正文"
                          value={String(blk.body_en ?? "")}
                          onChange={(v) => {
                            const next = [...d.blocks];
                            next[idx] = { ...blk, body_en: v };
                            setDraftState({ ...d, blocks: next });
                          }}
                        />
                        <TextControl
                          label="主 CTA 路由（站内相对路径）"
                          value={String(blk.cta_href ?? "")}
                          onChange={(v) => {
                            const next = [...d.blocks];
                            next[idx] = { ...blk, cta_href: v || null };
                            setDraftState({ ...d, blocks: next });
                          }}
                        />
                        <SelectControl
                          label="配图资产 Key"
                          value={String(blk.media_asset_key ?? "")}
                          onChange={(v) => {
                            const next = [...d.blocks];
                            next[idx] = { ...blk, media_asset_key: v || null };
                            setDraftState({ ...d, blocks: next });
                          }}
                          options={[
                            ["", "无配图"],
                            ...mediaOptions
                              .filter((m) => m.license_status !== "revoked")
                              .map((m) => [String(m.asset_key), `${m.asset_key} (${m.license_status})`] as [string, string]),
                          ]}
                        />
                      </div>
                    </div>
                  ))}

                  <div className="row flexwrap" style={{ gap: 8 }}>
                    {canEdit && <Action primary run={() => saveDraft(page)}>{copy("Save draft","保存草稿")}</Action>}
                    {canEdit && <Action run={() => saveDraft(page,true)}>{copy("Fill blank fields with approved translations","用批准译文补齐空白字段")}</Action>}
                    {canEdit && <Action run={() => requestTranslation(page)}>生成翻译建议 (ZH→EN)</Action>}
                    {canEdit && <Action run={() => runPreview(page, "desktop")}>桌面端草稿预览</Action>}
                    {canEdit && <Action run={() => runPreview(page, "mobile")}>移动端草稿预览</Action>}
                    {canEdit && (
                      <Action
                        run={async () => {
                          await request(`/staff/admin/website/pages/${page.id}/submit`, "POST", {
                            note: "Submitted via Admin Website Desk",
                          });
                          setBanner(`页面 ${page.slug} 已提交等待非作者审批发布。`);
                          refreshAll();
                        }}
                      >
                        提交独立审核
                      </Action>
                    )}
                    {canPublish && page.status === "in_review" && (
                      <Action
                        primary
                        run={async () => {
                          await request(`/staff/admin/website/pages/${page.id}/publish`, "POST", {
                            note: "Approved via Admin Website Desk",
                          });
                          setBanner(`页面 ${page.slug} 已原子发布并生效。`);
                          refreshAll();
                        }}
                      >
                        审批并原子发布（需 MFA + 非作者）
                      </Action>
                    )}
                  </div>

                  {previewData && (
                    <div
                      className="panel"
                      style={{
                        border: "2px dashed var(--accent, #2563eb)",
                        maxWidth: previewViewport === "mobile" ? 390 : "100%",
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between" }}>
                        <strong>
                          PREVIEW WATERMARK · DRAFT ({previewViewport}) · {previewData.robots}
                        </strong>
                        <Tag tone="yellow">未发布草稿 · 禁止索引</Tag>
                      </div>
                      <h4 style={{ marginTop: 8 }}>{previewData.page?.seo_title_zh}</h4>
                      <p className="muted small">{previewData.page?.seo_description_zh}</p>
                      {(previewData.page?.blocks as Row[] | undefined)?.map((b) => (
                        <div key={b.block_id} style={{ paddingTop: 6, borderTop: "1px solid #e5e7eb" }}>
                          <strong>{b.heading_zh}</strong>
                          <p className="small">{b.body_zh}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {versions.length > 0 && (
                    <div className="stack">
                      <h4>不可变发布历史与回滚</h4>
                      <div className="row flexwrap" style={{ gap: 8 }}>
                        <SelectControl
                          label="基准版本"
                          value={diffFrom}
                          onChange={setDiffFrom}
                          options={versions.map((v) => [String(v.version), `v${v.version}`] as [string, string])}
                        />
                        <SelectControl
                          label="对比版本"
                          value={diffTo}
                          onChange={setDiffTo}
                          options={versions.map((v) => [String(v.version), `v${v.version}`] as [string, string])}
                        />
                        <Action
                          run={async () => {
                            const res = (await request(
                              `/staff/admin/website/pages/${page.id}/diff?from=${diffFrom}&to=${diffTo}`,
                            )) as Row;
                            setDiffResult(res);
                          }}
                        >
                          比较版本差异
                        </Action>
                      </div>
                      {diffResult && (
                        <div className="notice small">
                          <strong>变更字段：</strong> {(diffResult.diff?.changed_fields ?? []).join(", ") || "无变化"}
                        </div>
                      )}
                      <Table
                        headers={["版本", "状态", "来源/回滚", "发布时间", "操作"]}
                        rows={versions.map((v) => [
                          `v${v.version}`,
                          <Tag key="st" tone={v.state === "PUBLISHED" ? "green" : "red"}>{v.state}</Tag>,
                          v.rollback_from_version ? `回滚自 v${v.rollback_from_version}` : v.is_system_seed ? "系统初始种子" : "非作者审批",
                          String(v.published_at).slice(0, 19),
                          canPublish ? (
                            <Action
                              key="rb"
                              sm
                              run={async () => {
                                await request(`/staff/admin/website/pages/${page.id}/rollback`, "POST", {
                                  target_version: Number(v.version),
                                  reason: `Rollback to v${v.version} via admin desk`,
                                });
                                setBanner(`已基于 v${v.version} 快照发布全新不可变回滚版本。`);
                                refreshAll();
                              }}
                            >
                              回滚为新版本
                            </Action>
                          ) : "-",
                        ])}
                      />
                    </div>
                  )}

                  {translations.length > 0 && (
                    <div className="stack">
                      <h4>动态翻译工作流状态（entity_type=cms_page）</h4>
                      <Table
                        headers={["字段", "目标语言", "修订", "状态", "人工锁定"]}
                        rows={translations.map((tr) => [
                          String(tr.field_key ?? ""),
                          String(tr.locale ?? ""),
                          `r${tr.revision}`,
                          String(tr.status ?? ""),
                          tr.human_locked ? "是" : "否",
                        ])}
                      />
                    </div>
                  )}

                  {canPublish &&
                    !["/", "/legal", "/legal/terms", "/legal/privacy"].includes(String(page.slug)) &&
                    page.status !== "archived" && (
                      <Form
                        label="归档下线（先检查站内引用）"
                        run={async (f) => {
                          await request(`/staff/admin/website/pages/${page.id}/archive`, "POST", {
                            reason: text(f, "reason"),
                          });
                          setBanner(`页面 ${page.slug} 已安全归档并移出公开导航与 sitemap。`);
                          refreshAll();
                        }}
                      >
                        <Field name="reason" label="归档原因（不少于6字）" required />
                      </Form>
                    )}
                </div>
              );
            })()}
          </Panel>
        </div>
      )}

      {tab === "examples" && <PublicReportDesk/>}

      {tab === "media" && (
        <div className="grid two">
          <Panel
            title="公开媒体与示例图片授权台账"
            subtitle="严格隔离私有订单证据；授权撤销后立即摘除公开映射并提示历史下载不可回收"
          >
            {mediaLoad.error && <ErrorBlock error={mediaLoad.error} />}
            <Table
              headers={["Asset Key", "用途", "授权状态", "Demonstration标识", "URL", "操作"]}
              rows={mediaAssets.map((m) => [
                <code className="code" key="k">{m.asset_key}</code>,
                String(m.usage_scope ?? ""),
                <Tag key="st" tone={MEDIA_TONE[String(m.license_status)] ?? "gray"}>{m.license_status}</Tag>,
                m.demonstration_badge ? "是 (Demo/Illustrative)" : "正式授权",
                <span key="u" className="small muted">{m.public_url}</span>,
                canPublish && m.license_status !== "revoked" ? (
                  <Action
                    key="rev"
                    sm
                    run={async () => {
                      const res = (await request(`/staff/admin/website/media/${m.id}/revoke`, "POST", {
                        reason: "Sample/media authorization revoked by admin",
                      })) as Row;
                      setBanner(`已撤回 ${m.asset_key}：${res.downloaded_copies_note}`);
                      refreshAll();
                    }}
                  >
                    撤回授权
                  </Action>
                ) : (m.revoked_reason ?? "-"),
              ])}
            />
          </Panel>
          <Panel title="新增公开媒体资产" subtitle="禁止引用 /api/、/private/、/orders/ 或 /evidence/ 私有路径">
            <Form
              label="登记公开媒体资产"
              run={async (f) => {
                const lic = text(f, "license_status");
                await request("/staff/admin/website/media", "POST", {
                  asset_key: text(f, "asset_key"),
                  public_url: text(f, "public_url"),
                  alt_zh: text(f, "alt_zh"),
                  alt_en: text(f, "alt_en"),
                  usage_scope: text(f, "usage_scope"),
                  license_status: lic,
                  demonstration_badge: lic === "synthetic_demo",
                  source_origin: text(f, "source_origin"),
                });
                setBanner("公开媒体资产已登记。");
                refreshAll();
              }}
            >
              <Field name="asset_key" label="Asset Key (小写字母/数字/下划线)" required />
              <Field name="public_url" label="公开 URL（/marketing/... 或 /brand/...）" required />
              <Field name="alt_zh" label="中文替代文本 (Alt)" required />
              <Field name="alt_en" label="英文替代文本 (Alt)" required />
              <Select
                name="usage_scope"
                label="使用范围"
                value="sample_report"
                choices={[
                  { id: "marketing", label: "marketing" },
                  { id: "sample_report", label: "sample_report" },
                  { id: "og_image", label: "og_image" },
                  { id: "brand", label: "brand" },
                ]}
              />
              <Select
                name="license_status"
                label="授权与脱敏状态"
                value="authorized_redacted"
                choices={[
                  { id: "owned", label: "owned (自有实拍)" },
                  { id: "licensed", label: "licensed (商业授权)" },
                  { id: "synthetic_demo", label: "synthetic_demo (演示数据)" },
                  { id: "authorized_redacted", label: "authorized_redacted (授权脱敏副本)" },
                ]}
              />
              <Field name="source_origin" label="来源说明" value="redacted_client_authorization" required />
            </Form>
          </Panel>
        </div>
      )}

      {tab === "seo" && (
        <Panel title="SEO 元数据、Canonical 与 Sitemap 索引核验">
          {seoLoad.error && <ErrorBlock error={seoLoad.error} />}
          {seoAudit && (
            <div className="stack">
              <div className="kpi-row">
                <div className="kpi-card">
                  <span className="muted small">总页面数</span>
                  <strong>{seoAudit.total_pages}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">已纳入 Sitemap</span>
                  <strong>{seoAudit.sitemap_included_count}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">存在告警页面</span>
                  <strong>{seoAudit.pages_with_warnings}</strong>
                </div>
              </div>
              <Table
                headers={["Slug", "状态", "Indexable", "纳入 Sitemap", "SEO 校验告警"]}
                rows={((seoAudit.items as Row[] | undefined) ?? []).map((i) => [
                  <code className="code" key="s">{i.slug}</code>,
                  String(i.status ?? ""),
                  i.indexable ? "是" : "否",
                  <Tag key="sm" tone={i.sitemap_included ? "green" : "gray"}>{i.sitemap_included ? "纳入" : "排除"}</Tag>,
                  (i.warnings ?? []).length > 0 ? i.warnings.join(", ") : "正常",
                ])}
              />
            </div>
          )}
        </Panel>
      )}

      {tab === "funnel" && (
        <Panel
          title="服务端获客转化漏斗（隐私合规 · 零 PII）"
          subtitle="仅聚合服务端匿名行为计数；绝不向第三方发送邮箱、手机号或令牌；无数据时不伪造转化率"
          badge={
            <SelectControl
              label="统计窗口"
              value={String(funnelDays)}
              onChange={(v) => setFunnelDays(Number(v))}
              options={[
                ["7", "近 7 天"],
                ["30", "近 30 天"],
                ["90", "近 90 天"],
              ]}
            />
          }
        >
          {funnelLoad.error && <ErrorBlock error={funnelLoad.error} />}
          {funnel && (
            <div className="stack">
              <div className="kpi-row">
                <div className="kpi-card">
                  <span className="muted small">服务页浏览 (page_view)</span>
                  <strong>{funnel.counts?.page_view ?? 0}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">开始估价 (estimate_started)</span>
                  <strong>{funnel.counts?.estimate_started ?? 0}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">成功出价 (estimate_succeeded)</span>
                  <strong>{funnel.counts?.estimate_succeeded ?? 0}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">人工报价转化 (manual_quote)</span>
                  <strong>{funnel.counts?.estimate_manual_quote ?? 0}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">提交询价 (inquiry_submitted)</span>
                  <strong>{funnel.counts?.inquiry_submitted ?? 0}</strong>
                </div>
                <div className="kpi-card">
                  <span className="muted small">进入下单 CTA (cta_checkout_click)</span>
                  <strong>{funnel.counts?.cta_checkout_click ?? 0}</strong>
                </div>
              </div>

              <div className="notice small">
                {funnel.has_data ? (
                  <>
                    估价完成率：
                    {funnel.conversion_rates?.estimate_completion_rate != null
                      ? `${(funnel.conversion_rates.estimate_completion_rate * 100).toFixed(1)}%`
                      : "暂无足够起始样本"}
                    {" · "}
                    估价后下单点击率：
                    {funnel.conversion_rates?.cta_after_estimate_rate != null
                      ? `${(funnel.conversion_rates.cta_after_estimate_rate * 100).toFixed(1)}%`
                      : "暂无足够出价样本"}
                  </>
                ) : (
                  "当前窗口暂无服务端真实访客行为记录（不显示虚假转化率；第三方营销脚本默认未加载）。"
                )}
              </div>
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}
