"use client";

import Link from "next/link";
import { useState } from "react";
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

const GROUP_LABELS: Record<string, string> = {
  all: "全部 28 域",
  commercial_catalog: "商业目录与定价",
  warehouse_logistics: "仓库、地区与物流",
  finance_storage: "财务、渠道与仓储",
  evidence_devices: "报告、媒体与设备",
  ai_i18n_cms: "AI、OCR、语言与 CMS",
  comms_governance: "主体、通知、权限与运维",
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
  if (!inv.data) return <p role="status">正在加载 S12 全域 28 域 Config Inventory…</p>;

  const domains: Row[] = Array.isArray(inv.data.domains) ? inv.data.domains : [];
  const filteredDomains = groupFilter === "all" ? domains : domains.filter((d) => d.group === groupFilter);
  const governedKeys: Row[] = Array.isArray(inv.data.governed_keys) ? inv.data.governed_keys : [];
  const pendingVersions: Row[] = Array.isArray(inv.data.pending_versions) ? inv.data.pending_versions : [];
  const safetyBaselines: Row[] = Array.isArray(inv.data.safety_baselines) ? inv.data.safety_baselines : [];

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Panel
        title={`全局 Config Inventory 与一致性治理（S12 · ${inv.data.total_domains ?? 28} 个权威配置域）`}
        subtitle={`当前配置缓存代数 Cache Generation: v${inv.data.cache_generation ?? 1} · 禁止未关联消费者字段、禁止安全开关旁路、禁止密钥导出。`}
        badge={
          <div className="actions">
            <Action
              primary
              sm
              run={async () => {
                const res = await request("/staff/admin/config/verify", "POST", {});
                setVerifyRes(res);
                setNotice(`完成 28 域一致性复验（${res.run?.run_code}）：结论 ${res.run?.overall_status}，已生效 ${res.run?.domains_configured} 域，草稿态 ${res.run?.domains_draft_only} 域，待配置/漂移 ${res.run?.domains_drift_or_incomplete} 域。`);
                inv.reload();
              }}
            >
              执行 28 域配置一致性复验
            </Action>
            <Action
              sm
              run={async () => {
                const res = await request("/staff/admin/config/export", "GET");
                setExportSnapshot(res);
                setNotice(`已生成零密钥脱敏配置快照（共 ${res.total_domains} 域），已自动剔除所有供应商密钥与凭证表。`);
              }}
            >
              导出脱敏配置清单（不含密钥）
            </Action>
          </div>
        }
      >
        {notice && <StatusBanner tone="success" title="配置治理状态已更新">{notice}</StatusBanner>}

        <div className="admin-toolbar" style={{ marginBottom: 12 }}>
          <label>
            配置域分组
            <select value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
              {Object.entries(GROUP_LABELS).map(([k, lbl]) => (
                <option key={k} value={k}>{lbl}</option>
              ))}
            </select>
          </label>
        </div>

        <Table
          headers={["配置域", "归属任务 / 规格", "状态", "权威数据表与实际消费者", "审批与快照保护", "权威管理入口"]}
          rows={filteredDomains.map((d: Row) => [
            <div key="n" className="cell-stack">
              <strong>{d.name_zh}</strong>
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
              <small className="muted">消费者：{Array.isArray(d.real_consumers) ? d.real_consumers.join(" · ") : ""}</small>
            </div>,
            <div key="g" className="cell-stack">
              <Tag tone={d.requires_sod_approval ? "yellow" : "blue"}>{d.requires_sod_approval ? "需双人SoD审批" : "超管MFA保存"}</Tag>
              <small className="muted">{d.historical_snapshot_protected ? "历史订单/报价快照冻结" : "全局规则"}</small>
            </div>,
            <Link key="go" className="button sm" href={String(d.admin_route)}>
              {d.admin_page_code} →
            </Link>,
          ])}
          empty="当前分组暂无配置域。"
        />
      </Panel>

      <Panel title="受控 app_config 版本化编辑、SoD 双人审批与安全回滚" subtitle="低风险开关保存即生成新版本并递增缓存代数；敏感开关（暂停全站接单、默认仓储天数/日费、生产销毁开关）强制生成待审批草稿由第二名 super_admin 批准生效。">
        <div className="admin-toolbar" style={{ marginBottom: 12 }}>
          <label>
            选择受控配置键
            <select value={selectedKey} onChange={(e) => setSelectedKey(e.target.value)}>
              {governedKeys.map((gk: Row) => (
                <option key={gk.key} value={gk.key}>
                  {gk.key} · {gk.name_zh} {gk.requires_sod ? "(SoD)" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>

        {keyDetail.error && <ErrorBlock error={keyDetail.error} />}
        {keyDetail.data && (
          <div style={{ display: "grid", gap: 12 }}>
            <div className="card">
              <strong>{keyDetail.data.key} · {keyDetail.data.name_zh}</strong>
              <p className="small muted">
                真实消费者：{Array.isArray(keyDetail.data.real_consumers) ? keyDetail.data.real_consumers.join(" · ") : ""} ·
                生效控制：{keyDetail.data.requires_sod ? "敏感配置（必须第二名超管审批）" : "低风险配置（MFA 直发或草稿）"}
              </p>
              <pre className="small" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>
                {JSON.stringify(keyDetail.data.live_value, null, 2)}
              </pre>
            </div>

            <Form
              key={`${keyDetail.data.key}-${keyDetail.data.updated_at ?? "none"}`}
              label="提交配置变更（JSON 值 + 变更审计说明）"
              run={async (f) => {
                let parsedVal: unknown;
                try {
                  parsedVal = JSON.parse(text(f, "value_json"));
                } catch {
                  throw new Error("请输入合法 JSON 格式的配置值（如 true、15 或 JSON 对象/数组）。");
                }
                const res = await request(`/staff/admin/config/${encodeURIComponent(selectedKey)}`, "PUT", {
                  value: parsedVal,
                  change_reason: text(f, "change_reason"),
                  mode: text(f, "mode") || undefined,
                  expected_updated_at: keyDetail.data?.updated_at ?? null,
                });
                setNotice(res.published_immediately ? `配置 ${selectedKey} 已发布 v${res.version?.version}（Cache v${res.cache_generation}）。` : `已创建待双人审批版本 v${res.version?.version}。`);
                inv.reload();
                keyDetail.reload();
                onSaved?.();
              }}
            >
              <Field name="value_json" label="目标配置值 (JSON)" value={JSON.stringify(keyDetail.data.live_value)} required />
              <Field name="change_reason" label="变更原因（审计留痕）" required />
              <Select
                name="mode"
                label="提交模式"
                choices={
                  keyDetail.data.requires_sod
                    ? [{ id: "draft", label: "提交待第二名超管审批 (SoD 强制)" }]
                    : [
                        { id: "publish", label: "校验后立即生成版本并发布" },
                        { id: "draft", label: "先存为待审批草稿" },
                      ]
                }
              />
            </Form>

            <Table
              headers={["版本", "状态", "值快照", "变更说明", "作者 / 审批人", "时间", "回滚 / 审批"]}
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
                        setNotice(`版本 v${v.version} 已由独立超管审批并发布（Cache v${res.cache_generation}）。`);
                        inv.reload();
                        keyDetail.reload();
                        onSaved?.();
                      }}
                    >
                      独立审批发布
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
                        setNotice(res.published_immediately ? `已回滚 ${selectedKey} 至 v${v.version} 数值并生成新版本。` : `已发起回滚至 v${v.version} 的双人审批请求。`);
                        inv.reload();
                        keyDetail.reload();
                        onSaved?.();
                      }}
                    >
                      回滚至此值
                    </Action>
                  )}
                </div>,
              ])}
              empty="暂无配置版本变更历史（首次保存或提交审批后将保留完整不可变版本轨迹）。"
            />
          </div>
        )}
      </Panel>

      {pendingVersions.length > 0 && (
        <Panel title="全局待双人审批（SoD）敏感配置队列" subtitle="草稿提交人禁止自批，必须由另一名在岗超级管理员核对并 MFA 确认。">
          <Table
            headers={["配置键", "版本", "提议值", "发起人", "原因", "操作"]}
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
                  setNotice(`已批准并发布 ${pv.config_key} v${pv.version}。`);
                  inv.reload();
                  keyDetail.reload();
                  onSaved?.();
                }}
              >
                审批并发布
              </Action>,
            ])}
            empty="当前无待审批敏感配置。"
          />
        </Panel>
      )}

      {comm.error && <ErrorBlock error={comm.error} />}
      {comm.data && (
        <Panel
          title="商业批准与正式配置准备（TASK-197B · BUSINESS_APPROVED 治理门禁）"
          subtitle={`当前状态：${comm.data.effective_commercial_status} · 生产发布状态：${comm.data.production_release_state}（归口 ${comm.data.production_approval_owner}）`}
        >
          <div className="metric-strip">
            <div className="metric">
              <span>商业审批态势</span>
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
              <small>配置/能力指纹：{String(comm.data.live_fingerprint ?? "").slice(0, 12)}…</small>
              <small>指定业务负责人：{comm.data.business_owner_user_id ?? "待双人审批指定"}</small>
            </div>
            <div className="metric">
              <span>缺失前置项</span>
              <strong>{(comm.data.missing_prerequisites ?? []).length} 项</strong>
              <small>未齐备禁止签发 BUSINESS_APPROVED</small>
            </div>
            <div className="metric">
              <span>生产启用闸门</span>
              <strong><Tag tone="gray">{comm.data.production_release_state}</Tag></strong>
              <small>197B 仅记录可正式配置，生产启用归 TASK-243</small>
            </div>
          </div>
          {Array.isArray(comm.data.missing_prerequisites) && comm.data.missing_prerequisites.length > 0 && (
            <Table
              headers={["缺失域", "阻断码", "说明"]}
              rows={comm.data.missing_prerequisites.map((m: Row) => [
                <span key="d" className="code">{m.domain}</span>,
                <Tag key="c" tone="yellow">{m.code}</Tag>,
                String(m.detail ?? ""),
              ])}
              empty=""
            />
          )}
          <Form
            label="生成商业审批候选包（DRAFT_CANDIDATE）"
            run={async (f) => {
              const body: Record<string, unknown> = {
                package_code: text(f, "package_code").trim().toUpperCase(),
              };
              const shiftRef = text(f, "shift_trial_evidence_ref").trim();
              if (shiftRef) body.shift_trial_evidence_ref = shiftRef;
              const note = text(f, "decision_note").trim();
              if (note) body.decision_note = note;
              const res = await request("/staff/admin/commercial-approval/packages", "POST", body);
              setNotice(`已生成商业候选审批包 ${res.package?.package_code}（缺失前置：${(res.missing_prerequisites ?? []).length} 项）。`);
              comm.reload();
            }}
          >
            <div className="grid two">
              <Field name="package_code" label="候选审批包编号" required />
              <Select name="shift_trial_evidence_ref" label="已复核 TASK-240 班次（批准前绑定）" required={false}
                choices={(comm.data.verified_shift_choices ?? []).map((shift: Row) => ({
                  id: shift.id, label: `${stamp(shift.reviewed_at)} · ${String(shift.candidate_git_sha).slice(0, 8)} · ${shift.id}`,
                }))} />
            </div>
            <Field name="decision_note" label="准备说明（可选）" required={false} />
          </Form>
          <Table
            headers={["候选包编号", "审批态", "生产态", "指纹前缀", "缺失前置", "时间", "业务负责人独立审批（需 MFA + SoD）"]}
            rows={(comm.data.packages ?? []).map((p: Row) => [
              <span key={p.id} className="code">{p.package_code}</span>,
              <Tag key="ds" tone={p.decision_state === "BUSINESS_APPROVED" && !comm.data?.config_drift_detected ? "green" : p.decision_state === "REJECTED" ? "red" : "yellow"}>
                {p.decision_state === "BUSINESS_APPROVED" && comm.data?.config_drift_detected ? "需重新审批" : p.decision_state}
              </Tag>,
              <Tag key="ps" tone="gray">{p.production_release_state}</Tag>,
              <span key="fp" className="code">{String(p.config_capability_fingerprint ?? "").slice(0, 10)}</span>,
              `${Array.isArray(p.missing_prerequisites_json) ? p.missing_prerequisites_json.length : 0} 项`,
              stamp(p.approved_at ?? p.created_at),
              p.decision_state === "DRAFT_CANDIDATE" ? (
                <Action
                  key="ops"
                  sm
                  primary={selectedCommPkg?.id === p.id}
                  run={async () => setSelectedCommPkg(p)}
                >
                  {selectedCommPkg?.id === p.id ? "正在裁决" : "填写审批/驳回"}
                </Action>
              ) : (
                <span key="done" className="small muted">{p.decision_state}</span>
              ),
            ])}
            empty="尚未生成商业审批候选包。"
          />
          {selectedCommPkg && selectedCommPkg.decision_state === "DRAFT_CANDIDATE" && (
            <Form
              label={`提交业务负责人裁决（${selectedCommPkg.package_code}）`}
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
                setNotice(`候选包 ${selectedCommPkg.package_code} 已更新为 ${out.package?.decision_state}（生产态维持 ${out.production_release_state}）。`);
                setSelectedCommPkg(null);
                comm.reload();
              }}
            >
              <div className="grid two">
                <Select
                  name="decision"
                  label="裁决结果"
                  value="approve"
                  choices={[
                    { id: "approve", label: "批准（BUSINESS_APPROVED，须齐备全部前置与 SoD）" },
                    { id: "reject", label: "驳回（REJECTED，须填写说明）" },
                  ]}
                />
                <div>
                  <div>TASK-240 班次证据：{selectedCommPkg.task240_shift_verification_id ?? "未绑定"}</div>
                  <div>R06 快照：{selectedCommPkg.r06_snapshot_id ?? "未绑定"}</div>
                </div>
              </div>
              <Field
                name="business_owner_attestation"
                label="业务负责人确认声明（批准必填，>= 12 字符）"
                required={false}
              />
              <Field
                name="decision_note"
                label="审批/驳回说明（驳回必填，>= 5 字符）"
                required={false}
              />
            </Form>
          )}
        </Panel>
      )}

      <Panel title="不可变安全底线（禁止配置旁路）" subtitle="以下红线在服务层与 PostgreSQL 触发器硬锁，不允许以任何开关或脚本在配置台降级或关闭。">
        <Table
          headers={["底线编号", "底线名称", "英文契约", "硬锁位置"]}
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
        <Panel title={`最新 28 域一致性复验批次：${verifyRes.run?.run_code ?? ""}`} subtitle={`状态：${verifyRes.run?.overall_status}`}>
          <pre className="small" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(verifyRes.run, null, 2)}</pre>
        </Panel>
      )}

      {exportSnapshot && (
        <Panel title="零密钥脱敏配置快照（含 redaction 声明）" subtitle={String(exportSnapshot.redaction_notice ?? "")}>
          <pre className="small" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(exportSnapshot, null, 2)}</pre>
        </Panel>
      )}
      {!verifyRes && Array.isArray(inv.data.recent_verifications) && inv.data.recent_verifications.length === 0 && (
        <Empty>点击右上角“执行 28 域配置一致性复验”即可留存不可变全局一致性核验记录。</Empty>
      )}
    </div>
  );
}
