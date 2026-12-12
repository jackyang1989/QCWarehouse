"use client";

import { useEffect, useState } from "react";
import { Action, ErrorBlock, Panel, request, Table, Tag, useLoad, type Row } from "./ui";

const kindLabels: Record<string, string> = {
  product_inspection: "单品/批量质检报告",
  sample_comparison: "供应商样品横向对比报告",
  golden_sample_matching: "确认样基准比对报告",
};

const stageLabels: Record<string, string> = {
  waiting: "等待生成",
  generating: "正在生成",
  rendering: "正在渲染",
  uploading: "正在上传",
  pending_qa: "待独立 QA 复核",
  qa_returned: "已定向退回整改",
  qa_approved: "全语种 QA 已通过（待发布）",
  render_failed: "渲染失败",
  publish_failed: "发布存储核验失败",
  published: "已正式原子发布",
};

const issueFilterOptions: Array<{ key: string; label: string }> = [
  { key: "ALL", label: "全部问题" },
  { key: "SIZE_OUT_OF_TOLERANCE", label: "尺寸超差" },
  { key: "DEFECTS", label: "缺陷" },
  { key: "INCOMPLETE", label: "未完成" },
  { key: "MISSING_PHOTO", label: "照片缺失" },
  { key: "BLURRY_PHOTO", label: "照片不清晰" },
  { key: "TRANSLATION_ISSUE", label: "异常描述/译文" },
  { key: "DATA_PHOTO_MISMATCH", label: "数据与照片不一致" },
  { key: "CUSTOMER_INSTRUCTION_UNMET", label: "客户要求未满足" },
  { key: "RETEST_PENDING", label: "复测待确认" },
];

const renderStatusTone = (status: string): "green" | "yellow" | "red" | "outline" => {
  if (status === "rendered") return "green";
  if (status === "pending_translation" || status === "rendering") return "yellow";
  if (status === "render_failed") return "red";
  return "outline";
};

function BusinessReportQaDetail({
  businessReportId,
  actor,
  onChanged,
}: {
  businessReportId: string;
  actor?: Row;
  onChanged: () => void;
}) {
  const [issueFilter, setIssueFilter] = useState<string>("ALL");
  const query = issueFilter !== "ALL" ? `?issue_category=${encodeURIComponent(issueFilter)}` : "";
  const { data, error, reload } = useLoad(`/staff/reports/business/${businessReportId}/qa-workbench${query}`);
  const [notice, setNotice] = useState("");
  const [returnTargetType, setReturnTargetType] = useState("translation_item");
  const [returnTargetRef, setReturnTargetRef] = useState("");
  const [returnCategory, setReturnCategory] = useState("TRANSLATION_ISSUE");
  const [returnOwnerRole, setReturnOwnerRole] = useState("translator");
  const [returnReason, setReturnReason] = useState("");

  const { data: effData } = useLoad("/staff/me/effective-permissions");
  const effectivePerms: string[] = Array.isArray(effData?.permissions) ? effData.permissions : [];
  const hasPermOrRole = (perms: string[], fallbackRoles: string[]) =>
    effectivePerms.length > 0
      ? perms.some((p) => effectivePerms.includes(p))
      : Boolean(actor?.roles?.some((r: string) => fallbackRoles.includes(r)));

  const canApprove = hasPermOrRole(["qc.qa_approve"], ["reviewer", "super_admin"]);
  const canReturn = hasPermOrRole(["qc.qa_reject"], ["reviewer", "super_admin"]);
  const canPublish = hasPermOrRole(["qc.report_publish"], ["reviewer", "super_admin"]);
  const awaitingRead = canApprove && (data?.variants ?? []).some((v: Row) =>
    v.render_status === "rendered" && v.qa_status === "pending_qa" && v.latest_artifact && !v.latest_artifact.opened_by_me);
  useEffect(() => {
    if (!awaitingRead) return;
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [awaitingRead, reload]);
  const canResolve = hasPermOrRole(["qc.execute", "report.facts_freeze"], ["inspector", "reviewer", "warehouse_admin", "super_admin"]);

  const [selectedVariantId, setSelectedVariantId] = useState("");
  const [returnTaskId, setReturnTaskId] = useState("");
  const [photoEditVersionId, setPhotoEditVersionId] = useState("");

  if (error) return <ErrorBlock error={error} />;
  if (!data) return <p role="status">正在加载独立 QA 复核台…</p>;

  const variants: Row[] = data.variants ?? [];
  const returnItems: Row[] = data.return_items ?? [];
  const releases: Row[] = data.releases ?? [];
  const localeReadiness: Record<string, { ready_for_publish: boolean; blockers: string[] }> =
    data.locale_readiness ?? {};
  const issueBuckets: Record<string, Row[]> = data.issue_buckets ?? {};
  const revisionDiff: Row = data.revision_diff ?? {};
  const factTasks: Row[] = Array.isArray(data.current_fact?.facts?.tasks)
    ? (data.current_fact.facts.tasks as Row[])
    : [];
  const defaultTargetVar = variants.find((v) => !v.published_at) ?? variants[0];
  const effectiveVariantId =
    selectedVariantId && variants.some((v) => String(v.id) === selectedVariantId && !v.published_at)
      ? selectedVariantId
      : String(defaultTargetVar?.id ?? "");
  const diffRows: Row[] = [
    ...(revisionDiff.measurement_and_fact_diffs ?? []),
    ...(revisionDiff.defect_diffs ?? []),
    ...(revisionDiff.translation_diffs ?? []),
  ];

  return (
    <div className="stack" style={{ gap: 12, marginTop: 12 }}>
      <div className="row between flexwrap" style={{ gap: 8 }}>
        <div>
          <strong>当前阶段：</strong>
          <Tag tone={data.stage === "published" ? "green" : data.stage === "publish_failed" || data.stage === "qa_returned" ? "red" : "yellow"}>
            {stageLabels[String(data.stage)] ?? String(data.stage)}
          </Tag>
        </div>
        <div className="actions">
          {Object.entries(localeReadiness).map(([loc, info]) => (
            <Tag key={loc} tone={info.ready_for_publish ? "green" : "yellow"}>
              {loc}: {info.ready_for_publish ? "可发布" : info.blockers.join(", ")}
            </Tag>
          ))}
        </div>
      </div>

      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}

      <div className="actions" style={{ flexWrap: "wrap", gap: 6 }}>
        {issueFilterOptions.map((opt) => {
          const count =
            opt.key === "ALL"
              ? Object.values(issueBuckets).reduce((acc, arr) => acc + arr.length, 0)
              : (issueBuckets[opt.key]?.length ?? 0);
          return (
            <button
              key={opt.key}
              type="button"
              className={`button sm${issueFilter === opt.key ? " primary" : ""}`}
              onClick={() => setIssueFilter(opt.key)}
            >
              {opt.label} ({count})
            </button>
          );
        })}
      </div>

      {Array.isArray(data.filtered_issues) && (
        <Table
          headers={["问题来源", "定位/键", "详情"]}
          rows={(data.filtered_issues as Row[]).map((it, idx) => [
            String(it.source ?? "—"),
            String(it.target_ref ?? it.item_key ?? it.defect_code ?? it.source_key ?? `#${idx + 1}`),
            <code key={idx} className="small">
              {JSON.stringify(it)}
            </code>,
          ])}
          empty="当前筛选分类下暂无问题项。"
        />
      )}

      {awaitingRead && (
        <div className="row between flexwrap" role="status">
          <span>请逐项打开候选全文，核对实测、译文和证据。下载记录仅验证版本，不代表批准。</span>
          <button type="button" className="button sm" onClick={reload}>刷新查阅状态</button>
        </div>
      )}
      <Table
        headers={["语种 / 产物", "修订版", "候选 SHA-256 / 漂移", "QA 状态", "独立复核操作"]}
        rows={variants.map((v: Row) => [
          <span key="l">
            {v.locale} · {v.artifact_kind}
          </span>,
          <span>r{v.generation_revision}</span>,
          <div key="h" className="cell-stack">
            {v.latest_artifact ? (
              <a
                className="code small"
                href={`/api/v1/staff/reports/render-artifacts/${v.latest_artifact.id}/download`}
                target="_blank"
                rel="noreferrer"
              >
                {v.artifact_kind === "pdf" ? "查阅 PDF（" + v.latest_artifact.page_count + " 页）" : "查阅在线报告"}
                <br />{String(v.candidate_sha256 ?? "").slice(0, 14)}…
              </a>
            ) : (
              <span className="muted small">尚无已渲染候选文件</span>
            )}
            {v.drift_detected && <Tag tone="red">检测到审批后漂移，须重渲染</Tag>}
          </div>,
          <Tag
            tone={
              v.qa_status === "qa_approved"
                ? "green"
                : v.qa_status === "qa_returned"
                  ? "red"
                  : "outline"
            }
          >
            {String(v.qa_status)}
          </Tag>,
          <div key="op" className="actions" style={{ gap: 6, flexWrap: "wrap" }}>
            {canApprove && v.qa_status === "pending_qa" && v.render_status === "rendered" && v.latest_artifact && !v.drift_detected && !v.published_at && (
              !v.latest_artifact.opened_by_me ? <Tag tone="yellow">请先查阅本版本</Tag> :
              <Action
                sm
                primary
                run={async () => {
                  const pdf = v.artifact_kind==="pdf";
                  if (!window.confirm(`确认已打开并核对 ${v.locale} ${pdf ? v.latest_artifact.page_count+" 页 PDF" : "在线报告"}的全部实测、译文和证据？\nSHA-256：${v.candidate_sha256}`)) return;
                  await request(`/staff/reports/variants/${v.id}/qa-review`, "POST", {
                    decision: "approve",
                    render_artifact_id:v.latest_artifact.id,
                    candidate_sha256:v.candidate_sha256,
                    checklist: { [pdf?"candidate_pdf_reviewed":"candidate_online_reviewed"]: true, fact_hash_verified: true },
                  });
                  setNotice(`已独立批准 ${v.locale} (${v.artifact_kind}) 候选版本。`);
                  reload();
                  onChanged();
                }}
              >
                独立 QA 批准
              </Action>
            )}
          </div>,
        ])}
      />

      {canReturn && variants.some(v => !v.published_at) && (
        <div className="card stack" style={{ gap: 8 }}>
          <strong>定向退回具体检查项 / 实测点 / 缺陷 / 照片 / 译文（不清空已验证项）</strong>
          <div className="row flexwrap" style={{ gap: 8 }}>
            <select
              value={effectiveVariantId}
              onChange={(e) => setSelectedVariantId(e.target.value)}
              aria-label="退回目标语言变体"
            >
              {variants
                .filter((v) => !v.published_at)
                .map((v) => (
                  <option key={String(v.id)} value={String(v.id)}>
                    {String(v.locale)} · {String(v.artifact_kind)} (r{String(v.generation_revision)})
                  </option>
                ))}
            </select>
            <select value={returnTargetType} onChange={(e) => setReturnTargetType(e.target.value)}>
              <option value="translation_item">译文条目 (translation_item)</option>
              <option value="measurement_point">尺寸测量点 (measurement_point)</option>
              <option value="checkpoint_result">检查项 (checkpoint_result)</option>
              <option value="defect_record">缺陷记录 (defect_record)</option>
              <option value="photo_evidence">原始照片 (photo_evidence)</option>
              <option value="photo_edit_version">标注照片版本 (photo_edit_version)</option>
              <option value="customer_requirement">客户要求 (customer_requirement)</option>
            </select>
            <select value={returnCategory} onChange={(e) => setReturnCategory(e.target.value)}>
              {issueFilterOptions
                .filter((o) => o.key !== "ALL")
                .map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
            </select>
            <select value={returnOwnerRole} onChange={(e) => setReturnOwnerRole(e.target.value)}>
              <option value="translator">译文校对 (translator)</option>
              <option value="inspector">质检员 (inspector)</option>
              <option value="photo_editor">照片标注 (photo_editor)</option>
              <option value="warehouse_admin">仓库主管 (warehouse_admin)</option>
            </select>
            {factTasks.length > 0 && (
              <select value={returnTaskId} onChange={(e) => setReturnTaskId(e.target.value)} aria-label="关联质检任务">
                <option value="">自动识别关联任务（可选）</option>
                {factTasks.map((t) => (
                  <option key={String(t.id)} value={String(t.id)}>
                    {String(t.item_code ?? String(t.id).slice(0, 8))} ({String(t.state)})
                  </option>
                ))}
              </select>
            )}
            <input
              value={returnTargetRef}
              onChange={(e) => setReturnTargetRef(e.target.value)}
              placeholder="目标编号或 key（如 body_length_cm / source_key）"
            />
            {returnTargetType === "photo_edit_version" && (
              <input
                value={photoEditVersionId}
                onChange={(e) => setPhotoEditVersionId(e.target.value)}
                placeholder="标注照片版本 UUID（可选）"
              />
            )}
            <input
              value={returnReason}
              onChange={(e) => setReturnReason(e.target.value)}
              placeholder="明确退回原因与整改要求"
            />
            <Action
              sm
              run={async () => {
                if (!effectiveVariantId) throw new Error("当前无可退回的未发布候选变体。");
                if (!returnTargetRef.trim() || returnReason.trim().length < 3) {
                  throw new Error("请填写目标编号与不少于 3 字的退回原因。");
                }
                await request(`/staff/reports/variants/${effectiveVariantId}/qa-return`, "POST", {
                  reason: returnReason.trim(),
                  verified_item_keys: data.carried_verified_item_keys ?? [],
                  items: [
                    {
                      target_type: returnTargetType,
                      target_ref: returnTargetRef.trim(),
                      ...(returnTaskId ? { task_id: returnTaskId } : {}),
                      ...(returnTargetType === "photo_edit_version" && photoEditVersionId.trim()
                        ? { photo_edit_version_id: photoEditVersionId.trim() }
                        : {}),
                      issue_category: returnCategory,
                      owner_role: returnOwnerRole,
                      reason: returnReason.trim(),
                    },
                  ],
                });
                setReturnTargetRef("");
                setReturnReason("");
                setPhotoEditVersionId("");
                setNotice("已创建定向 QA 退回项并保留已验证项目记录。");
                reload();
                onChanged();
              }}
            >
              提交定向退回
            </Action>
          </div>
        </div>
      )}

      {returnItems.length > 0 && (
        <Table
          headers={["退回对象", "问题分类", "责任岗位", "原因", "状态", "处理"]}
          rows={returnItems.map((ri: Row) => [
            `${ri.target_type}: ${ri.target_ref}`,
            String(ri.issue_category),
            String(ri.owner_role),
            String(ri.reason),
            <Tag
              key="st"
              tone={ri.status === "verified_by_qa" ? "green" : ri.status === "resolved" ? "yellow" : "red"}
            >
              {String(ri.status)}
            </Tag>,
            <div key="ac" className="actions" style={{ gap: 6 }}>
              {canResolve && ri.status === "open" && (
                <Action
                  sm
                  run={async () => {
                    await request(`/staff/reports/qa-returns/${ri.id}/resolve`, "POST", {
                      resolution_note: "已完成定向补正与复测核对",
                    });
                    setNotice("已标记定向退回项为已补正（resolved）。");
                    reload();
                    onChanged();
                  }}
                >
                  标记已补正
                </Action>
              )}
              {canApprove && ri.status === "resolved" && (
                <Action
                  sm
                  primary
                  run={async () => {
                    await request(`/staff/reports/qa-returns/${ri.id}/verify`, "POST", {});
                    setNotice("QA 已核验确认补正差异（verified_by_qa）。");
                    reload();
                    onChanged();
                  }}
                >
                  QA 核验关闭
                </Action>
              )}
            </div>,
          ])}
        />
      )}

      {diffRows.length > 0 && (
        <Table
          headers={["版本修订对比项", "修改前", "修改后"]}
          rows={diffRows.map((d: Row, idx) => [
            String(d.key ?? (d.source_key ? `${d.locale}:${d.source_key}` : `#${idx + 1}`)),
            String(d.before_value ?? d.before_translated_text ?? "—"),
            String(d.after_value ?? d.after_translated_text ?? "—"),
          ])}
        />
      )}

      {canPublish && variants.some(v => !v.published_at) && (
        <div className="actions" style={{ gap: 10, alignItems: "center" }}>
          <Action
            primary
            disabled={variants.some(v => !v.published_at && !localeReadiness[v.locale]?.ready_for_publish)}
            run={async () => {
              const res = await request(
                `/staff/reports/business/${businessReportId}/publish-release`,
                "POST",
                {},
              );
              setNotice(
                res?.already_published
                  ? `该版本已幂等发布（${res.release?.release_code}）。`
                  : `已原子发布正式报告（${res?.release?.release_code} · SHA ${String(res?.release?.bundle_sha256 ?? "").slice(0, 12)}）。`,
              );
              reload();
              onChanged();
            }}
          >
            核验全部候选并发布（按订单锁定的保管条款执行）
          </Action>
        </div>
      )}

      {releases.length > 0 && (
        <Table
          headers={["正式发布单", "发布类型", "交付语种", "整包 SHA-256", "免费仓储截至"]}
          rows={releases.map((rel: Row) => [
            <span key="rc" className="code">
              {rel.release_code}
            </span>,
            String(rel.release_kind),
            Array.isArray(rel.delivered_locales) ? rel.delivered_locales.join(", ") : "—",
            <span key="sha" className="code small">
              {String(rel.bundle_sha256).slice(0, 16)}…
            </span>,
            rel.free_storage_until ? String(rel.free_storage_until) : "未改动/复用原期限",
          ])}
        />
      )}
    </div>
  );
}

export function ReportFactsPanel({ orderId, actor }: { orderId?: string | null; actor?: Row }) {
  const { data, error, reload } = useLoad(
    orderId ? `/staff/orders/${orderId}/business-reports` : "",
  );
  const [notice, setNotice] = useState("");
  const [expandedReportId, setExpandedReportId] = useState<string | null>(null);

  const { data: effData } = useLoad("/staff/me/effective-permissions");
  const effectivePerms: string[] = Array.isArray(effData?.permissions) ? effData.permissions : [];
  const hasPermOrRole = (perms: string[], fallbackRoles: string[]) =>
    effectivePerms.length > 0
      ? perms.some((p) => effectivePerms.includes(p))
      : Boolean(actor?.roles?.some((r: string) => fallbackRoles.includes(r)));

  const canSupplement = hasPermOrRole(["report.locale_supplement"], ["support", "reviewer", "super_admin"]);
  const canRender = hasPermOrRole(["report.render_enqueue"], ["inspector", "reviewer", "super_admin"]);

  if (!orderId) return null;

  const reports: Row[] = data?.business_reports ?? [];

  return (
    <Panel
      title="冻结报告事实、独立 QA 工作台与多语种原子发布（Wave 53–55）"
      subtitle="每个语种均须独立核对 PDF 与在线候选。全部通过后一次发布；保管期按原订单承诺执行，缺少有效依据的订单待核对。"
    >
      <div className="actions" style={{ marginBottom: 8 }}>
        <button type="button" className="button sm" onClick={reload}>
          刷新事实与变体
        </button>
      </div>
      {error && <ErrorBlock error={error} />}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {!data && !error && <p role="status">正在加载业务报告事实与语言变体…</p>}
      {data && !error && (
        <>
          <Table
            headers={["业务报告编号", "报告类型", "当前冻结事实", "语言集 / 变体状态", "操作"]}
            rows={reports.map((br: Row) => {
              const fact = br.current_fact as Row | null;
              const variants: Row[] = br.live_variants ?? [];
              const localesPresent = new Set(variants.map((v) => String(v.locale)));
              const missingLocale = !localesPresent.has("zh-CN")
                ? "zh-CN"
                : !localesPresent.has("en-US")
                  ? "en-US"
                  : null;
              return [
                <span key="c" className="code">
                  {br.report_code}
                </span>,
                kindLabels[String(br.report_kind)] ?? br.report_kind,
                fact ? (
                  <div key="f" className="cell-stack">
                    <span>v{fact.fact_version}</span>
                    <small className="code muted">{String(fact.fact_hash).slice(0, 16)}…</small>
                  </div>
                ) : (
                  "—"
                ),
                <div key="v" className="cell-stack" style={{ gap: 4 }}>
                  {variants.map((v: Row) => (
                    <div key={v.id} className="actions" style={{ gap: 6 }}>
                      <Tag tone="outline">
                        {v.locale} · {v.artifact_kind} · r{v.generation_revision}
                      </Tag>
                      <Tag tone={renderStatusTone(String(v.render_status))}>
                        {String(v.render_status)}
                      </Tag>
                      <Tag tone={v.qa_status === "qa_approved" ? "green" : v.qa_status === "qa_returned" ? "red" : "outline"}>
                        QA: {String(v.qa_status)}
                      </Tag>
                      {canRender && v.render_status === "ready_to_render" && (
                        <Action
                          sm
                          run={async () => {
                            await request(`/staff/reports/variants/${v.id}/render-jobs`, "POST", {});
                            setNotice(`已为 ${v.locale}/${v.artifact_kind} 提交幂等渲染任务。`);
                            reload();
                          }}
                        >
                          排队渲染
                        </Action>
                      )}
                    </div>
                  ))}
                </div>,
                <div key="act" className="actions" style={{ gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className={`button sm${expandedReportId === br.id ? " primary" : ""}`}
                    onClick={() =>
                      setExpandedReportId(expandedReportId === br.id ? null : String(br.id))
                    }
                  >
                    {expandedReportId === br.id ? "收起独立 QA 台" : "打开独立 QA 台"}
                  </button>
                  {canSupplement && fact && missingLocale && (
                    <Action
                      sm
                      run={async () => {
                        await request(
                          `/staff/reports/business/${br.id}/supplement-locale`,
                          "POST",
                          { locale: missingLocale },
                        );
                        setNotice(`已基于当前冻结事实 v${fact.fact_version} 补充 ${missingLocale} 语言变体。`);
                        reload();
                      }}
                    >
                      补充 {missingLocale}
                    </Action>
                  )}
                </div>,
              ];
            })}
            empty="当前订单尚未生成结构化业务报告事实快照（可由检验/复核端触发冻结）。"
          />
          {expandedReportId && (
            <BusinessReportQaDetail
              businessReportId={expandedReportId}
              actor={actor}
              onChanged={reload}
            />
          )}
        </>
      )}
    </Panel>
  );
}
