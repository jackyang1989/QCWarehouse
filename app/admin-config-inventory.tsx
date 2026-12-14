"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import {
  Action,
  Empty,
  ErrorBlock,
  Field,
  Form,
  Panel,
  request,
  Select,
  stamp,
  Table,
  Tag,
  text,
  useLoad,
  type Row,
} from "./ui";
import { StatusBanner } from "./admin-labels";

const GROUP_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  all: { label_zh: "全部 28 域", label_en: "All 28 Domains" },
  commercial_catalog: { label_zh: "商业目录与定价", label_en: "Commercial Catalog & Pricing" },
  warehouse_logistics: { label_zh: "仓库、地区与物流", label_en: "Warehouse, Regions & Logistics" },
  finance_storage: { label_zh: "财务、渠道与仓储", label_en: "Finance, Channels & Storage" },
  evidence_devices: { label_zh: "报告、媒体与设备", label_en: "Reports, Media & Devices" },
  ai_i18n_cms: { label_zh: "AI、OCR、语言与 CMS", label_en: "AI, OCR, Languages & CMS" },
  comms_governance: { label_zh: "主体、通知、权限与运维", label_en: "Entities, Alerts, RBAC & Ops" },
};

const STATUS_TONE: Record<string, "green" | "yellow" | "red" | "gray"> = {
  configured: "green",
  verified_consistent: "green",
  published: "green",
  draft_only: "yellow",
  pending_approval: "yellow",
  incomplete_setup: "yellow",
  unconfigured: "gray",
  drift_detected: "red",
  superseded: "gray",
};

export function GlobalConfigInventoryDesk({ onSaved }: { onSaved?: () => void }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const inv = useLoad("/staff/admin/config/inventory");
  const comm = useLoad("/staff/admin/commercial-approval/overview");
  const [groupFilter, setGroupFilter] = useState("all");
  const [selectedKey, setSelectedKey] = useState("quotes.validity");
  const [notice, setNotice] = useState("");
  const [verifyRes, setVerifyRes] = useState<Row | null>(null);
  const [exportSnapshot, setExportSnapshot] = useState<Row | null>(null);
  const [selectedCommPkg, setSelectedCommPkg] = useState<Row | null>(null);

  const keyDetail = useLoad(selectedKey ? `/staff/admin/config/${encodeURIComponent(selectedKey)}` : null);

  if (inv.error) return <ErrorBlock error={inv.error} />;
  if (!inv.data) return <p role="status">{copy("正在加载 S12 全域 28 域 Config Inventory…", "Loading S12 28-Domain Config Inventory…")}</p>;

  const domains: Row[] = Array.isArray(inv.data.domains) ? inv.data.domains : [];
  const filteredDomains = groupFilter === "all" ? domains : domains.filter((d) => d.group === groupFilter);
  const governedKeys: Row[] = Array.isArray(inv.data.governed_keys) ? inv.data.governed_keys : [];
  const pendingVersions: Row[] = Array.isArray(inv.data.pending_versions) ? inv.data.pending_versions : [];
  const safetyBaselines: Row[] = Array.isArray(inv.data.safety_baselines) ? inv.data.safety_baselines : [];

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Panel
        title={copy(
          `全局 Config Inventory 与一致性治理（S12 · ${inv.data.total_domains ?? 28} 个权威配置域）`,
          `Global Config Inventory & Consistency Governance (S12 · ${inv.data.total_domains ?? 28} Authoritative Domains)`,
        )}
        subtitle={copy(
          `当前配置缓存代数 Cache Generation: v${inv.data.cache_generation ?? 1} · 禁止未关联消费者字段、禁止安全开关旁路、禁止密钥导出。`,
          `Cache Generation: v${inv.data.cache_generation ?? 1} · Disallows unlinked config fields, security bypasses, or plaintext secret export.`,
        )}
        badge={
          <div className="actions">
            <Action
              primary
              sm
              run={async () => {
                const res = await request("/staff/admin/config/verify", "POST", {});
                setVerifyRes(res);
                setNotice(
                  copy(
                    `完成 28 域一致性复验（${res.run?.run_code}）：结论 ${res.run?.overall_status}，已生效 ${res.run?.domains_configured} 域，草稿态 ${res.run?.domains_draft_only} 域，待配置/漂移 ${res.run?.domains_drift_or_incomplete} 域。`,
                    `28-domain consistency check (${res.run?.run_code}): status ${res.run?.overall_status}, configured ${res.run?.domains_configured}, draft-only ${res.run?.domains_draft_only}, drift/incomplete ${res.run?.domains_drift_or_incomplete}.`,
                  ),
                );
                inv.reload();
              }}
            >
              {copy("执行 28 域配置一致性复验", "Run 28-Domain Consistency Check")}
            </Action>
            <Action
              sm
              run={async () => {
                const res = await request("/staff/admin/config/export", "GET");
                setExportSnapshot(res);
                setNotice(
                  copy(
                    `已生成零密钥脱敏配置快照（共 ${res.total_domains} 域），已自动剔除所有供应商密钥与凭证表。`,
                    `Generated secret-free redacted config snapshot (${res.total_domains} domains); all provider secrets and credentials stripped.`,
                  ),
                );
              }}
            >
              {copy("导出脱敏配置清单（不含密钥）", "Export Redacted Inventory (No Secrets)")}
            </Action>
          </div>
        }
      >
        {notice && <StatusBanner tone="success" title={copy("配置治理状态已更新", "Configuration Status Updated")}>{notice}</StatusBanner>}

        <div className="admin-toolbar" style={{ marginBottom: 12 }}>
          <label>
            {copy("配置域分组", "Domain group")}
            <select value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
              {Object.entries(GROUP_LABELS).map(([k, entry]) => (
                <option key={k} value={k}>{isZh ? entry.label_zh : entry.label_en}</option>
              ))}
            </select>
          </label>
        </div>

        <Table
          headers={[copy("配置域", "Domain"), copy("归属任务 / 规格", "Owner / Spec"), copy("状态", "Status"), copy("权威数据表与实际消费者", "Tables & Consumers"), copy("审批与快照保护", "Approval & Snapshots"), copy("权威管理入口", "Admin Desk")]}
          rows={filteredDomains.map((d: Row) => [
            <div key="n" className="cell-stack">
              <strong>{isZh ? d.name_zh : (d.name_en ?? d.name_zh)}</strong>
              <small className="code">{d.domain_id}</small>
            </div>,
            <div key="t" className="cell-stack">
              <span className="code">{d.owner_task}</span>
              <small className="muted">{d.spec_ref}</small>
            </div>,
            <div key="st" className="cell-stack">
              <Tag tone={STATUS_TONE[String(d.live_status)] ?? "gray"}>{d.live_status}</Tag>
              <small className="muted">{d.status_note}</small>
            </div>,
            <div key="c" className="cell-stack">
              <small className="code">{Array.isArray(d.authoritative_tables) ? d.authoritative_tables.join(", ") : ""}</small>
              <small className="muted">{copy("消费者：", "Consumers: ")}{Array.isArray(d.real_consumers) ? d.real_consumers.join(" · ") : ""}</small>
            </div>,
            <div key="g" className="cell-stack">
              <Tag tone={d.requires_sod_approval ? "yellow" : "blue"}>{d.requires_sod_approval ? copy("需双人SoD审批", "SoD Approval") : copy("超管MFA保存", "Super Admin MFA")}</Tag>
              <small className="muted">{d.historical_snapshot_protected ? copy("历史订单/报价快照冻结", "Historical snapshots frozen") : copy("全局规则", "Global policy")}</small>
            </div>,
            <Link key="go" className="button sm" href={String(d.admin_route)}>
              {d.admin_page_code} →
            </Link>,
          ])}
          empty={copy("当前分组暂无配置域。", "No domains in selected group.")}
        />
      </Panel>

      <Panel
        title={copy("受控 app_config 版本化编辑、SoD 双人审批与安全回滚", "Controlled app_config Revisions, SoD Approval & Rollback")}
        subtitle={copy(
          "低风险开关保存即生成新版本并递增缓存代数；敏感开关（暂停全站接单、默认仓储天数/日费、生产销毁开关）强制生成待审批草稿由第二名 super_admin 批准生效。",
          "Low-risk keys publish immediately and bump cache generation; sensitive switches (global intake pause, default storage days/rates, production purge) require second super_admin SoD approval.",
        )}
      >
        <div className="admin-toolbar" style={{ marginBottom: 12 }}>
          <label>
            {copy("选择受控配置键", "Select config key")}
            <select value={selectedKey} onChange={(e) => setSelectedKey(e.target.value)}>
              {governedKeys.map((gk: Row) => (
                <option key={gk.key} value={gk.key}>
                  {gk.key} · {isZh ? gk.name_zh : (gk.name_en ?? gk.name_zh)} {gk.requires_sod ? "(SoD)" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>

        {keyDetail.error && <ErrorBlock error={keyDetail.error} />}
        {keyDetail.data && (
          <div style={{ display: "grid", gap: 12 }}>
            <div className="card">
              <strong>{keyDetail.data.key} · {isZh ? keyDetail.data.name_zh : (keyDetail.data.name_en ?? keyDetail.data.name_zh)}</strong>
              <p className="small muted">
                {copy("真实消费者：", "Consumers: ")}{Array.isArray(keyDetail.data.real_consumers) ? keyDetail.data.real_consumers.join(" · ") : ""} ·{" "}
                {copy("生效控制：", "Control: ")}
                {keyDetail.data.requires_sod
                  ? copy("敏感配置（必须第二名超管审批）", "Sensitive (second super_admin approval required)")
                  : copy("低风险配置（MFA 直发或草稿）", "Low risk (MFA immediate or draft)")}
              </p>
              <pre className="small" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>
                {JSON.stringify(keyDetail.data.live_value, null, 2)}
              </pre>
            </div>

            <Form
              key={`${keyDetail.data.key}-${keyDetail.data.updated_at ?? "none"}`}
              label={copy("提交配置变更（JSON 值 + 变更审计说明）", "Submit Config Update (JSON + Audit Reason)")}
              run={async (f) => {
                let parsedVal: unknown;
                try {
                  parsedVal = JSON.parse(text(f, "value_json"));
                } catch {
                  throw new Error(copy("请输入合法 JSON 格式的配置值（如 true、15 或 JSON 对象/数组）。", "Enter a valid JSON value (e.g. true, 15, object, or array)."));
                }
                const res = await request(`/staff/admin/config/${encodeURIComponent(selectedKey)}`, "PUT", {
                  value: parsedVal,
                  change_reason: text(f, "change_reason"),
                  mode: text(f, "mode") || undefined,
                  expected_updated_at: keyDetail.data?.updated_at ?? null,
                });
                setNotice(
                  res.published_immediately
                    ? copy(`配置 ${selectedKey} 已发布 v${res.version?.version}（Cache v${res.cache_generation}）。`, `Published ${selectedKey} v${res.version?.version} (Cache v${res.cache_generation}).`)
                    : copy(`已创建待双人审批版本 v${res.version?.version}。`, `Created SoD-pending revision v${res.version?.version}.`),
                );
                inv.reload();
                keyDetail.reload();
                onSaved?.();
              }}
            >
              <Field name="value_json" label={copy("目标配置值 (JSON)", "Target Value (JSON)")} value={JSON.stringify(keyDetail.data.live_value)} required />
              <Field name="change_reason" label={copy("变更原因（审计留痕）", "Change Reason (Audited)")} required />
              <Select
                name="mode"
                label={copy("提交模式", "Submission Mode")}
                choices={
                  keyDetail.data.requires_sod
                    ? [{ id: "draft", label: copy("提交待第二名超管审批 (SoD 强制)", "Submit for second super_admin approval (SoD)") }]
                    : [
                        { id: "publish", label: copy("校验后立即生成版本并发布", "Validate & publish immediately") },
                        { id: "draft", label: copy("先存为待审批草稿", "Save as pending draft") },
                      ]
                }
              />
            </Form>

            <Table
              headers={[copy("版本", "Version"), copy("状态", "Status"), copy("值快照", "Value Snapshot"), copy("变更说明", "Reason"), copy("作者 / 审批人", "Author / Reviewer"), copy("时间", "Time"), copy("回滚 / 审批", "Approve / Rollback")]}
              rows={(keyDetail.data.versions ?? []).map((v: Row) => [
                `v${v.version}`,
                <Tag key="st" tone={STATUS_TONE[String(v.status)] ?? "gray"}>{v.status}</Tag>,
                <code key="val" className="small">{JSON.stringify(v.value_json)}</code>,
                v.change_reason,
                `${v.authored_by_name ?? "Author"} / ${v.approved_by_name ?? "—"}`,
                stamp(v.published_at ?? v.created_at),
                <div key="act" className="actions">
                  {(v.status === "draft" || v.status === "pending_approval") && (
                    <Action
                      sm
                      primary
                      run={async () => {
                        const res = await request(
                          `/staff/admin/config/${encodeURIComponent(selectedKey)}/versions/${v.id}/approve`,
                          "POST",
                          {},
                        );
                        setNotice(copy(`版本 v${v.version} 已由独立超管审批并发布（Cache v${res.cache_generation}）。`, `Version v${v.version} approved independently and published (Cache v${res.cache_generation}).`));
                        inv.reload();
                        keyDetail.reload();
                        onSaved?.();
                      }}
                    >
                      {copy("独立审批发布", "Approve & Publish")}
                    </Action>
                  )}
                  {(v.status === "superseded" || v.status === "published") && (
                    <Action
                      sm
                      run={async () => {
                        const res = await request(
                          `/staff/admin/config/${encodeURIComponent(selectedKey)}/rollback`,
                          "POST",
                          { target_version_id: v.id, reason: `Rollback ${selectedKey} to v${v.version}` },
                        );
                        setNotice(
                          res.published_immediately
                            ? copy(`已回滚 ${selectedKey} 至 v${v.version} 数值并生成新版本。`, `Rolled back ${selectedKey} to v${v.version} in a new published revision.`)
                            : copy(`已发起回滚至 v${v.version} 的双人审批请求。`, `Submitted rollback to v${v.version} for SoD approval.`),
                        );
                        inv.reload();
                        keyDetail.reload();
                        onSaved?.();
                      }}
                    >
                      {copy("回滚至此值", "Rollback to Value")}
                    </Action>
                  )}
                </div>,
              ])}
              empty={copy("暂无配置版本变更历史（首次保存或提交审批后将保留完整不可变版本轨迹）。", "No configuration revision history yet.")}
            />
          </div>
        )}
      </Panel>

      {pendingVersions.length > 0 && (
        <Panel title={copy("全局待双人审批（SoD）敏感配置队列", "Pending Dual-Control (SoD) Config Approvals")} subtitle={copy("草稿提交人禁止自批，必须由另一名在岗超级管理员核对并 MFA 确认。", "Authors cannot self-approve; a second active super_admin with MFA must confirm.")}>
          <Table
            headers={[copy("配置键", "Key"), copy("版本", "Version"), copy("提议值", "Proposed Value"), copy("发起人", "Author"), copy("原因", "Reason"), copy("操作", "Action")]}
            rows={pendingVersions.map((pv: Row) => [
              <span key="k" className="code">{pv.config_key}</span>,
              `v${pv.version}`,
              <code key="v" className="small">{JSON.stringify(pv.value_json)}</code>,
              pv.authored_by_name ?? pv.authored_by,
              pv.change_reason,
              <Action
                key="app"
                sm
                primary
                run={async () => {
                  await request(`/staff/admin/config/${encodeURIComponent(String(pv.config_key))}/versions/${pv.id}/approve`, "POST", {});
                  setNotice(copy(`已批准并发布 ${pv.config_key} v${pv.version}。`, `Approved and published ${pv.config_key} v${pv.version}.`));
                  inv.reload();
                  keyDetail.reload();
                  onSaved?.();
                }}
              >
                {copy("审批并发布", "Approve & Publish")}
              </Action>,
            ])}
            empty={copy("当前无待审批敏感配置。", "No pending sensitive config changes.")}
          />
        </Panel>
      )}

      {comm.error && <ErrorBlock error={comm.error} />}
      {comm.data && (
        <Panel
          title={copy("商业批准与正式配置准备（TASK-197B · BUSINESS_APPROVED 治理门禁）", "Commercial Approval & Official Config Gate (TASK-197B · BUSINESS_APPROVED)")}
          subtitle={copy(
            `当前状态：${comm.data.effective_commercial_status} · 生产发布状态：${comm.data.production_release_state}（归口 ${comm.data.production_approval_owner}）`,
            `Effective status: ${comm.data.effective_commercial_status} · Production gate: ${comm.data.production_release_state} (owner ${comm.data.production_approval_owner})`,
          )}
        >
          <div className="metric-strip">
            <div className="metric">
              <span>{copy("商业审批态势", "Commercial Approval Status")}</span>
              <strong>
                <Tag
                  tone={
                    comm.data.effective_commercial_status === "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG"
                      ? "green"
                      : comm.data.effective_commercial_status === "REAPPROVAL_REQUIRED_CONFIG_DRIFT"
                        ? "red"
                        : "yellow"
                  }
                >
                  {comm.data.effective_commercial_status}
                </Tag>
              </strong>
              <small>{copy("配置/能力指纹：", "Config fingerprint: ")}{String(comm.data.live_fingerprint ?? "").slice(0, 12)}…</small>
              <small>{copy("指定业务负责人：", "Business owner: ")}{comm.data.business_owner_user_id ?? copy("待双人审批指定", "Assigned at SoD sign-off")}</small>
            </div>
            <div className="metric">
              <span>{copy("缺失前置项", "Missing Prerequisites")}</span>
              <strong>{copy(`${(comm.data.missing_prerequisites ?? []).length} 项`, `${(comm.data.missing_prerequisites ?? []).length} item(s)`)}</strong>
              <small>{copy("未齐备禁止签发 BUSINESS_APPROVED", "Blocks BUSINESS_APPROVED until resolved")}</small>
            </div>
            <div className="metric">
              <span>{copy("生产启用闸门", "Production Release Gate")}</span>
              <strong><Tag tone="gray">{comm.data.production_release_state}</Tag></strong>
              <small>{copy("197B 仅记录可正式配置，生产启用归 TASK-243", "197B covers official readiness only; go-live belongs to TASK-243")}</small>
            </div>
          </div>
          {Array.isArray(comm.data.missing_prerequisites) && comm.data.missing_prerequisites.length > 0 && (
            <Table
              headers={[copy("缺失域", "Domain"), copy("阻断码", "Blocker Code"), copy("说明", "Detail")]}
              rows={comm.data.missing_prerequisites.map((m: Row) => [
                <span key="d" className="code">{m.domain}</span>,
                <Tag key="c" tone="yellow">{m.code}</Tag>,
                String(m.detail ?? ""),
              ])}
              empty=""
            />
          )}
          <Form
            label={copy("生成商业审批候选包（DRAFT_CANDIDATE）", "Create Commercial Approval Candidate (DRAFT_CANDIDATE)")}
            run={async (f) => {
              const body: Record<string, unknown> = {
                package_code: text(f, "package_code").trim().toUpperCase(),
              };
              const shiftRef = text(f, "shift_trial_evidence_ref").trim();
              if (shiftRef) body.shift_trial_evidence_ref = shiftRef;
              const note = text(f, "decision_note").trim();
              if (note) body.decision_note = note;
              const res = await request("/staff/admin/commercial-approval/packages", "POST", body);
              setNotice(
                copy(
                  `已生成商业候选审批包 ${res.package?.package_code}（缺失前置：${(res.missing_prerequisites ?? []).length} 项）。`,
                  `Created commercial approval candidate ${res.package?.package_code} (${(res.missing_prerequisites ?? []).length} missing prerequisite(s)).`,
                ),
              );
              comm.reload();
            }}
          >
            <div className="grid two">
              <Field name="package_code" label={copy("候选审批包编号", "Candidate package code")} required />
              <Select name="shift_trial_evidence_ref" label={copy("已复核 TASK-240 班次（批准前绑定）", "Verified TASK-240 Shift (bind before approval)")} required={false}
                choices={(comm.data.verified_shift_choices ?? []).map((shift: Row) => ({
                  id: shift.id, label: `${stamp(shift.reviewed_at)} · ${String(shift.candidate_git_sha).slice(0, 8)} · ${shift.id}`,
                }))} />
            </div>
            <Field name="decision_note" label={copy("准备说明（可选）", "Preparation note (optional)")} required={false} />
          </Form>
          <Table
            headers={[copy("候选包编号", "Package Code"), copy("审批态", "Decision"), copy("生产态", "Release State"), copy("指纹前缀", "Fingerprint"), copy("缺失前置", "Missing Prereqs"), copy("时间", "Time"), copy("业务负责人独立审批（需 MFA + SoD）", "Business Owner Sign-Off (MFA + SoD)")]}
            rows={(comm.data.packages ?? []).map((p: Row) => [
              <span key={p.id} className="code">{p.package_code}</span>,
              <Tag key="ds" tone={p.decision_state === "BUSINESS_APPROVED" && !comm.data?.config_drift_detected ? "green" : p.decision_state === "REJECTED" ? "red" : "yellow"}>
                {p.decision_state === "BUSINESS_APPROVED" && comm.data?.config_drift_detected ? copy("需重新审批", "Re-approval required") : p.decision_state}
              </Tag>,
              <Tag key="ps" tone="gray">{p.production_release_state}</Tag>,
              <span key="fp" className="code">{String(p.config_capability_fingerprint ?? "").slice(0, 10)}</span>,
              copy(`${Array.isArray(p.missing_prerequisites_json) ? p.missing_prerequisites_json.length : 0} 项`, `${Array.isArray(p.missing_prerequisites_json) ? p.missing_prerequisites_json.length : 0} item(s)`),
              stamp(p.approved_at ?? p.created_at),
              p.decision_state === "DRAFT_CANDIDATE" ? (
                <Action
                  key="ops"
                  sm
                  primary={selectedCommPkg?.id === p.id}
                  run={async () => setSelectedCommPkg(p)}
                >
                  {selectedCommPkg?.id === p.id ? copy("正在裁决", "Reviewing") : copy("填写审批/驳回", "Approve / Reject")}
                </Action>
              ) : (
                <span key="done" className="small muted">{p.decision_state}</span>
              ),
            ])}
            empty={copy("尚未生成商业审批候选包。", "No commercial approval candidate packages created.")}
          />
          {selectedCommPkg && selectedCommPkg.decision_state === "DRAFT_CANDIDATE" && (
            <Form
              label={copy(`提交业务负责人裁决（${selectedCommPkg.package_code}）`, `Submit Business Owner Decision (${selectedCommPkg.package_code})`)}
              run={async (f) => {
                const decision = text(f, "decision") === "reject" ? "reject" : "approve";
                const payload: Record<string, unknown> = { decision };
                const att = text(f, "business_owner_attestation").trim();
                const note = text(f, "decision_note").trim();
                if (att) payload.business_owner_attestation = att;
                if (note) payload.decision_note = note;
                const out = await request(
                  `/staff/admin/commercial-approval/packages/${selectedCommPkg.id}/decide`,
                  "POST",
                  payload,
                );
                setNotice(
                  copy(
                    `候选包 ${selectedCommPkg.package_code} 已更新为 ${out.package?.decision_state}（生产态维持 ${out.production_release_state}）。`,
                    `Candidate ${selectedCommPkg.package_code} updated to ${out.package?.decision_state} (release state remains ${out.production_release_state}).`,
                  ),
                );
                setSelectedCommPkg(null);
                comm.reload();
              }}
            >
              <div className="grid two">
                <Select
                  name="decision"
                  label={copy("裁决结果", "Decision")}
                  value="approve"
                  choices={[
                    { id: "approve", label: copy("批准（BUSINESS_APPROVED，须齐备全部前置与 SoD）", "Approve (BUSINESS_APPROVED, requires all prerequisites & SoD)") },
                    { id: "reject", label: copy("驳回（REJECTED，须填写说明）", "Reject (REJECTED, note required)") },
                  ]}
                />
                <div>
                  <div>{copy("TASK-240 班次证据：", "TASK-240 shift evidence: ")}{selectedCommPkg.task240_shift_verification_id ?? copy("未绑定", "Unbound")}</div>
                  <div>{copy("R06 快照：", "R06 snapshot: ")}{selectedCommPkg.r06_snapshot_id ?? copy("未绑定", "Unbound")}</div>
                </div>
              </div>
              <Field
                name="business_owner_attestation"
                label={copy("业务负责人确认声明（批准必填，>= 12 字符）", "Business owner attestation (required for approve, >= 12 chars)")}
                required={false}
              />
              <Field
                name="decision_note"
                label={copy("审批/驳回说明（驳回必填，>= 5 字符）", "Decision note (required for reject, >= 5 chars)")}
                required={false}
              />
            </Form>
          )}
        </Panel>
      )}

      <Panel title={copy("不可变安全底线（禁止配置旁路）", "Immutable Security Baselines (Bypass Prohibited)")} subtitle={copy("以下红线在服务层与 PostgreSQL 触发器硬锁，不允许以任何开关或脚本在配置台降级或关闭。", "Hard-enforced in service logic and PostgreSQL triggers; cannot be weakened or bypassed from config.")}>
        <Table
          headers={[copy("底线编号", "Code"), copy("底线名称", "Baseline (ZH)"), copy("英文契约", "Baseline (EN)"), copy("硬锁位置", "Enforced In")]}
          rows={safetyBaselines.map((b: Row) => [
            <span key="c" className="code">{b.code}</span>,
            b.name_zh,
            b.name_en,
            <span key="e" className="small muted">{b.enforced_in}</span>,
          ])}
          empty=""
        />
      </Panel>

      {verifyRes && (
        <Panel title={copy(`最新 28 域一致性复验批次：${verifyRes.run?.run_code ?? ""}`, `Latest 28-Domain Consistency Run: ${verifyRes.run?.run_code ?? ""}`)} subtitle={`${copy("状态：", "Status: ")}${verifyRes.run?.overall_status}`}>
          <pre className="small" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(verifyRes.run, null, 2)}</pre>
        </Panel>
      )}

      {exportSnapshot && (
        <Panel title={copy("零密钥脱敏配置快照（含 redaction 声明）", "Redacted Secret-Free Config Snapshot")} subtitle={String(exportSnapshot.redaction_notice ?? "")}>
          <pre className="small" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(exportSnapshot, null, 2)}</pre>
        </Panel>
      )}
      {!verifyRes && Array.isArray(inv.data.recent_verifications) && inv.data.recent_verifications.length === 0 && (
        <Empty>{copy("点击右上角“执行 28 域配置一致性复验”即可留存不可变全局一致性核验记录。", "Run the 28-domain consistency check above to record an immutable verification log.")}</Empty>
      )}
    </div>
  );
}
