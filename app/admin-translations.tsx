"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { Action, ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import { useLocale } from "./i18n-client";
import { CategoryLocalizationDesk } from "./category-localization";
import { TranslationComparison, translationPurposeLabel, translationStatusLabel } from "./translation-comparison";
import { AI_PURPOSE_CODES } from "../packages/core/ai-contract";
import type { Actor } from "../packages/core/common";

const BATCH_STATUS_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  completed: "green",
  running: "blue",
  queued: "blue",
  paused: "yellow",
  partial_failed: "yellow",
  failed: "red",
  cancelled: "gray",
};

export function AdminTranslationsDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const overview = useLoad("/staff/admin/i18n/overview");
  const translationsLoad = useLoad("/staff/admin/i18n/translations");
  const batchesLoad = useLoad("/staff/admin/translations/batches");

  const [tab, setTab] = useState<"completeness" | "review" | "batches" | "category_names">("completeness");
  const [categoryDraft, setCategoryDraft] = useState<string>();
  const diffRequest = useRef(0);
  const [selectedBatchId, setSelectedBatchId] = useState<string>("");
  const [previewParams, setPreviewParams] = useState<{
    purpose_code: string;
    source_locale: string;
    target_locale: string;
    entity_types: string[];
  } | null>(null);
  const [previewInfo, setPreviewInfo] = useState<Record<string, any> | null>(null);
  const [diffInfo, setDiffInfo] = useState<Record<string, any> | null>(null);
  const [batchDetail, setBatchDetail] = useState<Record<string, any> | null>(null);
  const [publishCheckResult, setPublishCheckResult] = useState<Record<string, any> | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const ov = overview.data as Record<string, any> | undefined;
  const locales = (ov?.locales ?? []) as Row[];
  const breakdown = ((ov?.dynamic_completeness?.breakdown ?? []) as Row[]);
  const totals = ov?.dynamic_completeness as Record<string, number> | undefined;
  const translations = ((translationsLoad.data as { translations?: Row[] } | undefined)?.translations ?? []) as Row[];
  const batches = ((batchesLoad.data as { batches?: Row[] } | undefined)?.batches ?? []) as Row[];
  const isSuperAdmin = actor.kind === "staff" && actor.roles.includes("super_admin");
  const canReview = actor.kind === "staff" && (actor.roles.includes("reviewer") || isSuperAdmin);
  const canBatch = actor.kind === "staff" && (isSuperAdmin || actor.roles.includes("template_admin"));

  function reloadAll() {
    overview.reload();
    translationsLoad.reload();
    batchesLoad.reload();
  }

  return (
    <div className="stack">
      <Panel
        title={copy("Translation and review", "翻译与审核")}
        subtitle={copy("Review changes to translated content and manage batch jobs.", "核对译文变更，管理批量翻译任务。")}
      >
        <div className="row flexwrap" style={{ gap: 8, alignItems: "center" }}>
          {([
            ["completeness", copy("Completeness", "译文完整度")],
            ["category_names", copy("Category names", "类目名称")],
            ["review", copy(`Review queue (${translations.length})`, `审核队列（${translations.length}）`)],
            ["batches", copy(`Batch jobs (${batches.length})`, `批量任务（${batches.length}）`)],
          ] as const).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={`button sm${tab === k ? " primary" : ""}`}
              onClick={() => setTab(k)}
            >
              {lbl}
            </button>
          ))}
          <Link className="button sm" href="/admin/integrations/ai">
            {copy("Provider settings →", "供应商与用途配置 →")}
          </Link>
        </div>
        {banner && <div className="line-note" style={{ marginTop: 10 }}>{banner}</div>}
      </Panel>

      {overview.error && <ErrorBlock error={overview.error} />}
      {translationsLoad.error && <ErrorBlock error={translationsLoad.error} />}
      {batchesLoad.error && <ErrorBlock error={batchesLoad.error} />}
      {err ? <ErrorBlock error={err instanceof Error ? err.message : String(err)} /> : null}

      {tab === "category_names" && <CategoryLocalizationDesk actor={actor} initialDraft={categoryDraft} onPublished={reloadAll}/>}
      {tab === "completeness" && (
        <div className="stack">
          <Panel title={copy("Languages", "已注册语言架构与隔离控制（未来语种架构存在但不提前发布）")}>
            <Table
              headers={[
                "BCP47",
                copy("Name", "名称"),
                copy("Public path", "公开路径"),
                copy("Tier", "核心语种"),
                copy("Enabled", "启用"),
                copy("Selectable", "可选切换"),
                copy("Manage", "管理"),
              ]}
              empty={copy("No languages.", "暂无语种")}
              rows={locales.map((l) => [
                <code key="c">{String(l.code)}</code>,
                `${String(l.native_label)} / ${String(l.english_label)}`,
                <code>{String(l.public_path_prefix || "/")}</code>,
                l.is_core ? <Tag key="core" tone="blue">{copy("Core", "核心")}</Tag> : copy("Reserved", "扩展预留"),
                <Tag key="en" tone={l.enabled ? "green" : "gray"}>{l.enabled ? copy("Enabled", "已启用") : copy("Disabled", "隔离禁用")}</Tag>,
                <Tag key="sel" tone={l.selectable ? "green" : "gray"}>{l.selectable ? copy("Selectable", "可选") : copy("Hidden", "隐藏")}</Tag>,
                isSuperAdmin && !l.is_core ? (
                  <Action
                    key="tog"
                    sm
                    run={async () => {
                      await request(`/staff/admin/i18n/locales/${encodeURIComponent(String(l.code))}/status`, "POST", {
                        enabled: !l.enabled,
                      });
                      setBanner(copy(`Updated enabled status for ${l.code}.`, `已更新语种 ${l.code} 启用状态`));
                      reloadAll();
                    }}
                  >
                    {l.enabled ? copy("Disable", "禁用隔离") : copy("Enable after checks", "校验后启用")}
                  </Action>
                ) : null,
              ])}
            />
          </Panel>

          <Panel title={copy("Translation completeness", "动态字段双语真实完整度统计（未翻译/待更新计入分母，不虚报 100%）")}>
            {totals && (
              <div className="row flexwrap" style={{ gap: 16, marginBottom: 12 }}>
                <div><strong>{copy("Total fields:", "动态记录总字段数：")} </strong>{totals.total_latest}</div>
                <div><strong>{copy("Published:", "已发布：")} </strong>{totals.published_count}</div>
                <div><strong>{copy("Approved (pending publish):", "已审待发：")} </strong>{totals.approved_count}</div>
                <div><strong>{copy("Pending / Draft / Review:", "待翻译 / 草稿 / 待审：")} </strong>{totals.pending_or_draft_count}</div>
                <div><strong>{copy("Stale / Failed:", "源变更待更新 / 失败：")} </strong>{totals.stale_or_failed_count}</div>
              </div>
            )}
            <Table
              headers={[copy("Entity type", "业务对象类型"), copy("Target locale", "目标语言"), copy("Status", "状态"), copy("Latest field count", "最新字段数")]}
              empty={copy("No translations recorded.", "暂无动态翻译明细记录")}
              rows={breakdown.map((b) => [
                <code key="et">{String(b.entity_type)}</code>,
                <code key="loc">{String(b.locale)}</code>,
                translationStatusLabel(String(b.status), locale),
                String(b.count),
              ])}
            />
          </Panel>
        </div>
      )}

      {tab === "review" && (
        <div className="stack">
          <Panel title={copy("Translation review queue", "译文审核队列")}>
            <Table
              headers={copy("Field|Language|Revision|Status|Candidate|Translation|Actions", "字段|语言|版本|当前状态|候选状态|译文摘要|操作").split("|")}
              empty={copy("No translations yet.", "暂无译文记录。")}
              rows={translations.map((r) => [
                <span key="ef">{r.entity_type==="category_label_draft" ? copy("Category name", "类目名称")
                  : <><code>{String(r.entity_type)}</code> · {String(r.field_key)}</>}</span>,
                <code key="l">{String(r.locale)}</code>,
                `r${r.revision}`,
                <Tag key="st" tone={r.status === "published" ? "green" : r.status === "stale" || r.status === "failed" ? "red" : "yellow"}>{translationStatusLabel(String(r.status), locale)}</Tag>,
                r.candidate_status ? <Tag key="cs" tone={r.candidate_status === "stale_candidate" ? "red" : "blue"}>{translationStatusLabel(String(r.candidate_status), locale)}</Tag> : "—",
                String(r.translated_text ?? "—").slice(0, 48),
                <div key="op" className="row flexwrap" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="button sm"
                    onClick={async () => {
                      const requestId = ++diffRequest.current;
                      setDiffInfo(null);
                      setErr(null);
                      try {
                        const d = (await request(`/staff/admin/translations/${r.id}/diff`)) as Record<string, any>;
                        if (diffRequest.current === requestId) setDiffInfo(d);
                      } catch (e) {
                        if (diffRequest.current === requestId) setErr(e);
                      }
                    }}
                  >
                    {copy("Compare", "查看对照")}
                  </button>
                </div>,
              ])}
            />
          </Panel>

          {diffInfo && (
            <Panel title={copy("Compare translation versions", "译文版本对照")}>
              <TranslationComparison
                key={`${diffInfo.translation.id}:${diffInfo.candidate_status}:${diffInfo.candidate_text}`}
                source={String(diffInfo.source_text ?? "")}
                current={String(diffInfo.current_text ?? "")}
                candidate={String(diffInfo.candidate_text ?? "")}
                stale={Boolean(diffInfo.source_changed_since_candidate) || diffInfo.candidate_status === "stale_candidate"}
                humanLocked={Boolean(diffInfo.translation.human_locked)}
                canAct={canReview && ["pending_apply", "stale_candidate"].includes(diffInfo.candidate_status)}
                onApply={async (confirm) => {
                  await request(`/staff/admin/translations/${diffInfo.translation.id}/apply-candidate`, "POST", {
                    expected_revision: Number(diffInfo.translation.revision),
                    confirm_overwrite_human_lock: confirm,
                  });
                  setBanner(copy("Candidate submitted as a new draft for review.", "候选已作为新草稿提交审核。"));
                  setDiffInfo(null);
                  reloadAll();
                }}
                onReject={async () => {
                  await request(`/staff/admin/translations/${diffInfo.translation.id}/reject-candidate`, "POST", {});
                  setDiffInfo(null);
                  reloadAll();
                }}
              />
              <div className="form-actions">
                {diffInfo.translation.entity_type==="category_label_draft" ?
                  <button type="button" className="button sm" onClick={()=>{
                    setCategoryDraft(diffInfo.translation.entity_id);
                    setTab("category_names");
                  }}>{copy("Review the catalog draft", "查看类目草稿")}</button>
                  : canReview && diffInfo.translation.created_by !== actor.id &&
                  ["human_draft", "machine_draft", "pending_review", "approved"].includes(diffInfo.translation.status) && (
                  <Action sm primary run={async () => {
                    const decision = diffInfo.translation.status === "approved" ? "publish" : "approve";
                    const result = await request(`/staff/admin/i18n/translations/${diffInfo.translation.id}/decide`, "POST", { decision }) as { translation: Row };
                    setDiffInfo((current) => current?.translation.id === result.translation.id ? { ...current, translation: result.translation } : current);
                    reloadAll();
                  }}>
                    {diffInfo.translation.status === "approved" ? copy("Publish approved translation", "发布已审核译文") : copy("Approve translation", "审核通过")}
                  </Action>
                )}
              </div>
              {Array.isArray(diffInfo.history) && diffInfo.history.length > 0 && (
                <details>
                  <summary>{copy("Revision history", "版本历史")}</summary>
                  <Table headers={copy("Revision|Status|Translation", "版本|状态|译文").split("|")}
                    rows={(diffInfo.history as Row[]).map(r => [String(r.revision), translationStatusLabel(String(r.status), locale), String(r.translated_text ?? "—")])} />
                </details>
              )}
            </Panel>
          )}
        </div>
      )}

      {tab === "batches" && (
        <div className="stack">
          <Panel title={copy("Batch translation jobs", "受控批量翻译运行与队列监控")}>
            <Table
              headers={[
                copy("Use case", "用途"),
                copy("Locale pair", "语言对"),
                copy("Total / Protected skipped", "计划/跳过受保护"),
                copy("Estimated cost", "费用预估"),
                copy("Status", "状态"),
                copy("Progress (Done/Failed/Left)", "进度(完成/失败/剩余)"),
                copy("Actions", "操作"),
              ]}
              empty={copy("No batch jobs.", "暂无批量翻译运行记录")}
              rows={batches.map((b) => [
                <span key="p">{translationPurposeLabel(String(b.purpose_code), locale)}</span>,
                `${String(b.source_locale)} → ${String(b.target_locale)}`,
                `${b.total_items} / ${copy("protected skipped", "保护跳过")} ${b.skipped_protected_items}`,
                b.estimated_cost_cents === null ? copy("Unknown (rate pending)", "未知(待核费率)") : `${b.estimated_cost_cents} cents (${String(b.estimate_currency)})`,
                <Tag key="s" tone={BATCH_STATUS_TONE[String(b.status)] ?? "gray"}>{translationStatusLabel(String(b.status), locale)}</Tag>,
                `${b.done_count ?? 0} / ${b.failed_count ?? 0} / ${b.remaining_count ?? 0}`,
                <div key="op" className="row flexwrap" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="button sm"
                    onClick={async () => {
                      setSelectedBatchId(String(b.id));
                      setErr(null);
                      try {
                        const res = (await request(`/staff/admin/translations/batches/${b.id}`)) as Record<string, any>;
                        setBatchDetail(res);
                      } catch (e) {
                        setErr(e);
                      }
                    }}
                  >
                    {copy("Details", "明细")}
                  </button>
                  {canBatch && (b.status === "queued" || b.status === "running") && (
                    <Action sm run={async () => { await request(`/staff/admin/translations/batches/${b.id}/pause`, "POST", {}); setBanner(copy("Batch job paused.", "批量任务已暂停")); reloadAll(); }}>{copy("Pause", "暂停")}</Action>
                  )}
                  {canBatch && b.status === "paused" && (
                    <Action sm run={async () => { await request(`/staff/admin/translations/batches/${b.id}/resume`, "POST", {}); setBanner(copy("Batch job resumed.", "已恢复执行")); reloadAll(); }}>{copy("Resume", "恢复")}</Action>
                  )}
                  {canBatch && !["completed", "cancelled"].includes(String(b.status)) && (
                    <Action sm run={async () => { await request(`/staff/admin/translations/batches/${b.id}/cancel`, "POST", {}); setBanner(copy("Remaining items cancelled.", "已取消未发送项")); reloadAll(); }}>{copy("Cancel", "取消")}</Action>
                  )}
                  {canBatch && Number(b.failed_count ?? 0) > 0 && b.status !== "cancelled" && (
                    <Action sm run={async () => { await request(`/staff/admin/translations/batches/${b.id}/retry-failed`, "POST", {}); setBanner(copy("Retried failed items.", "已重试失败子项")); reloadAll(); }}>{copy("Retry failed items", "仅重试失败")}</Action>
                  )}
                  {isSuperAdmin && (
                    <a className="button sm" href={`/api/v1/staff/admin/translations/batches/${b.id}/export`}>{copy("Export redacted CSV", "导出脱敏CSV")}</a>
                  )}
                </div>,
              ])}
            />
          </Panel>

          {batchDetail && (
            <Panel title={`${copy("Batch job items", "批量任务分项明细")} (${selectedBatchId.slice(0, 8)}…)`}>
              <Table
                headers={[copy("Entity", "对象"), copy("Field", "字段"), copy("Status", "状态"), copy("Error code", "错误码"), copy("Source excerpt", "源文本摘要")]}
                empty={copy("No items.", "无分项")}
                rows={((batchDetail.items ?? []) as Row[]).map((it) => [
                  <code>{String(it.entity_type)}:{String(it.entity_id).slice(0, 8)}</code>,
                  <code>{String(it.field_key)}</code>,
                  translationStatusLabel(String(it.status), locale),
                  String(it.error_code ?? "—"),
                  String(it.source_text ?? "").slice(0, 50),
                ])}
              />
            </Panel>
          )}

          {canBatch && (
            <Panel title={copy("Preview a batch translation", "预估用量成本并创建批量翻译任务")}>
              <Form
                label={copy("Estimate scope and cost", "预估批量范围与成本（不实际扣费）")}
                run={async (fd) => {
                  const types = text(fd, "entity_types").split(",").map((s) => s.trim()).filter(Boolean);
                  const params = {
                    purpose_code: text(fd, "purpose_code"),
                    source_locale: text(fd, "source_locale"),
                    target_locale: text(fd, "target_locale"),
                    entity_types: types,
                  };
                  const res = (await request("/staff/admin/translations/batches/preview", "POST", {
                    ...params,
                    only_missing_or_stale: true,
                    protect_human_locked: true,
                  })) as Record<string, any>;
                  setPreviewParams(params);
                  setPreviewInfo(res);
                }}
              >
                <label>{copy("Use case", "用途路由")}
                  <select name="purpose_code" defaultValue="KNOWLEDGE_TRANSLATION_DRAFT">
                    {AI_PURPOSE_CODES.map((c) => <option key={c} value={c}>{translationPurposeLabel(c, locale)}</option>)}
                  </select>
                </label>
                <label>{copy("Source language", "源语言")}
                  <select name="source_locale" defaultValue="zh-CN">
                    <option value="zh-CN">zh-CN</option>
                    <option value="en-US">en-US</option>
                  </select>
                </label>
                <label>{copy("Target language", "目标语言")}
                  <select name="target_locale" defaultValue="en-US">
                    <option value="en-US">en-US</option>
                    <option value="zh-CN">zh-CN</option>
                  </select>
                </label>
                <label>{copy("Limit to object types (optional)", "筛选对象类型 (逗号分隔，留空扫描全部缺失/待更新项)")} <input name="entity_types" placeholder="category, inspection_template" /></label>
              </Form>

              {previewInfo && previewParams && (
                <div className="line-note" style={{ marginTop: 10 }}>
                  <div>
                    {copy("To process:", "待处理：")} {previewInfo.total_to_process} · {copy("Protected skipped:", "保护跳过：")} {previewInfo.skipped_protected_items} ·{" "}
                    {copy("Glossary hits (0 cost):", "术语直击(0费)：")} {previewInfo.glossary_hits} ·{" "}
                    {copy("Estimated max cost:", "预估上限费用：")} {previewInfo.estimated_cost_cents === null ? copy("Unknown (rate pending)", "未知(待配置费率)") : `${previewInfo.estimated_cost_cents} cents (${previewInfo.estimate_currency})`}
                  </div>
                  <div className="muted" style={{ marginBottom: 8 }}>{String(previewInfo.estimate_disclaimer)}</div>
                  {Number(previewInfo.total_to_process ?? 0) > 0 && (
                    <Action
                      sm
                      primary
                      run={async () => {
                        await request("/staff/admin/translations/batches", "POST", {
                          idempotency_key: `ui-batch-${Date.now()}`,
                          ...previewParams,
                          only_missing_or_stale: true,
                          protect_human_locked: true,
                        });
                        setBanner(copy("Batch translation job queued with confirmed cost estimate (human-locked translations preserved).", "已按确认的费用预估创建并入队批量翻译任务（默认保护人工已审内容）。"));
                        setPreviewInfo(null);
                        setPreviewParams(null);
                        reloadAll();
                      }}
                    >
                      {copy("Confirm scope & estimate and start batch", "确认范围与预估并启动批量翻译任务")}
                    </Action>
                  )}
                </div>
              )}
            </Panel>
          )}
        </div>
      )}

      {(canReview || canBatch) && (
        <Panel
          title={copy("Translation integrity, readiness check & locale snapshots", "译文完整性治理、发布校验与不可变快照")}
          subtitle={copy("Mark updated source text as stale, verify required publish locales, and freeze immutable translation snapshots.", "对变更原文标旧待复审、执行发布前多语完整度校验，并生成不可变历史版本快照。")}
        >
          <div className="ops-columns">
            <details>
              <summary className="button sm">{copy("Mark entity translations stale", "标旧待复审原文")}</summary>
              <Form
                label={copy("Mark translations stale", "标记待更新译文")}
                run={async (f) => {
                  const fk = text(f, "field_key").trim();
                  const res = (await request("/staff/admin/i18n/translations/mark-stale", "POST", {
                    entity_type: text(f, "entity_type"),
                    entity_id: text(f, "entity_id"),
                    ...(fk ? { field_key: fk } : {}),
                    new_source_text: text(f, "new_source_text"),
                  })) as Row;
                  setBanner(copy(
                    `Marked ${String(res.marked_stale ?? 0)} translation(s) stale for review.`,
                    `已标记 ${String(res.marked_stale ?? 0)} 条关联译文为待更新重审。`,
                  ));
                  reloadAll();
                }}
              >
                <label>{copy("Entity type", "实体类型")}<input name="entity_type" required placeholder="knowledge_article" /></label>
                <label>{copy("Entity UUID", "实体 UUID")}<input name="entity_id" required /></label>
                <label>{copy("Field key (optional)", "字段键（选填）")}<input name="field_key" placeholder="title" /></label>
                <label>{copy("New source text", "更新后源文本")}<textarea name="new_source_text" rows={2} required /></label>
              </Form>
            </details>

            <details>
              <summary className="button sm">{copy("Pre-publish translation check", "发布前多语就绪校验")}</summary>
              <Form
                label={copy("Run publish readiness check", "执行发布就绪校验")}
                run={async (f) => {
                  const res = (await request("/staff/admin/translations/publish-check", "POST", {
                    entity_type: text(f, "entity_type"),
                    entity_id: text(f, "entity_id"),
                    required_fields: text(f, "required_fields").split(",").map((s) => s.trim()).filter(Boolean),
                    required_locales: text(f, "required_locales").split(",").map((s) => s.trim()).filter(Boolean),
                  })) as Row;
                  setPublishCheckResult(res);
                  setBanner(copy("Publish readiness check finished.", "多语发布就绪校验已完成。"));
                }}
              >
                <label>{copy("Entity type", "实体类型")}<input name="entity_type" required placeholder="knowledge_article" /></label>
                <label>{copy("Entity UUID", "实体 UUID")}<input name="entity_id" required /></label>
                <label>{copy("Required fields (comma separated)", "必填字段（逗号分隔）")}<input name="required_fields" required defaultValue="title,body" /></label>
                <label>{copy("Required locales (comma separated)", "要求语言（逗号分隔）")}<input name="required_locales" required defaultValue="zh-CN,en-US" /></label>
              </Form>
              {publishCheckResult && (
                <div className="line-note small" style={{ marginTop: 8 }}>
                  <strong>{publishCheckResult.ready ? copy("Ready to publish", "已通过多语校验") : copy("Missing translations", "存在缺失或未审批译文")}</strong>
                  {Array.isArray(publishCheckResult.missing) && publishCheckResult.missing.length > 0 && (
                    <span> · {copy("Missing count", "缺失项数")}: {publishCheckResult.missing.length}</span>
                  )}
                </div>
              )}
            </details>

            <details>
              <summary className="button sm">{copy("Create immutable locale snapshot", "创建不可变历史语言快照")}</summary>
              <Form
                label={copy("Save immutable snapshot", "保存不可变语言快照")}
                run={async (f) => {
                  let srcTexts: Record<string, string> = {};
                  try {
                    const parsed = JSON.parse(text(f, "source_texts_json"));
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) srcTexts = parsed;
                    else throw new Error();
                  } catch {
                    throw new Error(copy("Provide a valid JSON object for source texts.", "源文映射必须为合法 JSON 对象。"));
                  }
                  const res = (await request("/staff/admin/i18n/snapshots", "POST", {
                    entity_type: text(f, "entity_type"),
                    entity_id: text(f, "entity_id"),
                    entity_version: Number(text(f, "entity_version")) || 1,
                    locale: text(f, "locale"),
                    field_keys: text(f, "field_keys").split(",").map((s) => s.trim()).filter(Boolean),
                    source_texts: srcTexts,
                  })) as Row;
                  setBanner(copy(
                    `Immutable locale snapshot saved (${String(res.snapshot?.id ?? res.id ?? "OK")}).`,
                    `不可变历史语言快照已保存（${String(res.snapshot?.id ?? res.id ?? "OK")}）。`,
                  ));
                }}
              >
                <label>{copy("Entity type", "实体类型")}<input name="entity_type" required placeholder="knowledge_article" /></label>
                <label>{copy("Entity UUID", "实体 UUID")}<input name="entity_id" required /></label>
                <label>{copy("Entity version", "版本号")}<input name="entity_version" type="number" min={1} required defaultValue={1} /></label>
                <label>{copy("Locale", "快照语言")}
                  <select name="locale" defaultValue="en-US">
                    <option value="en-US">en-US</option>
                    <option value="zh-CN">zh-CN</option>
                  </select>
                </label>
                <label>{copy("Field keys (comma separated)", "字段清单（逗号分隔）")}<input name="field_keys" required defaultValue="title,body" /></label>
                <label>{copy("Source texts JSON", "源文本 JSON 对象")}<textarea name="source_texts_json" rows={2} required defaultValue='{"title":"","body":""}' /></label>
              </Form>
            </details>
          </div>
        </Panel>
      )}
    </div>
  );
}
