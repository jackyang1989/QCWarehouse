"use client";

import Link from "next/link";
import { useState } from "react";
import { Empty, ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

const TOMBSTONE_KIND_ZH: Record<string, string> = {
  device_revocation: "离职/撤销设备禁连",
  staff_session_revocation: "员工全端会话撤销",
  report_share_revocation: "失效报告分享拦截",
  media_controlled_delete: "受控删除媒体禁复活",
  customer_account_closure: "已关户客户登录冻结",
  customer_session_revocation: "客户安全会话撤销",
  payment_link_revocation: "已作废/退款免登录链接",
  whatsapp_consent_revocation: "WhatsApp 撤回授权抑制",
  ai_cache_purge: "租户 AI 缓存与队列清理",
  privacy_deidentification: "隐私去标识字段与收件码停用",
};

const BACKUP_STATUS_TONE = (status: string | undefined): "green" | "yellow" | "red" | "blue" | "gray" =>
  status === "verified" || status === "restore_verified" || status === "passed" || status === "approved_for_ops_runbook"
    ? "green"
    : status === "awaiting_restore_drill" || status === "integrity_verified" || status === "pending_approval"
      ? "blue"
      : status === "degraded" || status === "failed" || status === "rejected"
        ? "red"
        : "gray";

export function AdminBackupsDesk() {
  const overview = useLoad("/staff/admin/backups/overview");
  const d = overview.data;
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();

  return (
    <>
      <div className="page-head">
        <h1>真实系统备份、独立副本与防复活恢复中心（PAGE-M28）</h1>
        <p className="muted">
          遵循 §68 严禁伪造绿色与同桶假备份：展示真实清单元数据、独立存储副本校验、干净隔离环境恢复演练（禁外发副作用）、10 类失效域防复活墓碑及双人 SoD 生产恢复运维审批。
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="button sm" href="/admin/operations">前往 Worker 运行池与系统健康 (PAGE-M15) →</Link>
        </div>
      </div>

      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !overview.error && <p role="status">正在加载备份策略与恢复验证记录…</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label="备份与防复活真实态势">
            <div className="metric">
              <span>诚实备份恢复态势</span>
              <strong><Tag tone={BACKUP_STATUS_TONE(d.honest_status)}>{d.honest_status}</Tag></strong>
              <small>仅独立副本+隔离演练通过才标 verified</small>
            </div>
            <div className="metric">
              <span>独立异域存储副本</span>
              <strong><Tag tone={d.independent_storage_copies?.distinct_backup_target_configured ? "green" : "yellow"}>{d.independent_storage_copies?.status ?? "unconfigured"}</Tag></strong>
              <small>禁止与主桶共用同实例</small>
            </div>
            <div className="metric">
              <span>备份批次 / 隔离演练</span>
              <strong>{(d.backup_runs ?? []).length} / {(d.restore_verification_runs ?? []).length}</strong>
              <small>均配 55000 不可变触发器</small>
            </div>
            <div className="metric">
              <span>防复活墓碑类型覆盖</span>
              <strong>{(d.tombstone_counts ?? []).length} / 10</strong>
              <small>恢复后自动重放校验防僵尸复活</small>
            </div>
          </div>

          <div className="ops-columns">
            <Panel title="自动备份策略与独立副本目标（§68.2）">
              <Form
                label="更新备份策略（需要 MFA）"
                run={async (f) => {
                  setErr(undefined);
                  try {
                    const tgt = text(f, "backup_target_instance_id").trim();
                    await request("/staff/admin/backups/policy", "PUT", {
                      enabled: f.get("enabled") === "on",
                      schedule_cron: text(f, "schedule_cron"),
                      retention_daily_count: Number(text(f, "retention_daily_count") || 30),
                      retention_weekly_count: Number(text(f, "retention_weekly_count") || 12),
                      backup_target_instance_id: tgt || null,
                      db_backup_mode: text(f, "db_backup_mode"),
                      encryption_key_version: text(f, "encryption_key_version"),
                      target_rpo_seconds: Number(text(f, "target_rpo_seconds") || 86400),
                      target_rto_seconds: Number(text(f, "target_rto_seconds") || 14400),
                    });
                    setNotice("备份策略已更新。");
                    overview.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : String(e));
                    throw e;
                  }
                }}
              >
                <div className="grid two">
                  <label><input type="checkbox" name="enabled" defaultChecked={Boolean(d.policy?.enabled ?? true)} /> 启用定期逻辑备份</label>
                  <label>数据库模式<select name="db_backup_mode" defaultValue={d.policy?.db_backup_mode ?? "logical_pg_dump"}>
                    <option value="logical_pg_dump">logical_pg_dump（逻辑全量转储）</option>
                    <option value="physical_wal_pitr">physical_wal_pitr（物理 WAL/PITR）</option>
                  </select></label>
                </div>
                <div className="grid two">
                  <label>调度 Cron<input name="schedule_cron" defaultValue={d.policy?.schedule_cron ?? "0 3 * * *"} required /></label>
                  <label>独立备份存储实例<select name="backup_target_instance_id" defaultValue={d.policy?.backup_target_instance_id ?? ""}>
                    <option value="">暂未配置独立备份桶（unconfigured）</option>
                    {(d.independent_storage_copies?.instances ?? []).filter((i: Row) => i.storage_role !== "primary" && i.lifecycle_state === "active").map((i: Row) => (
                      <option key={i.id} value={i.id}>{i.instance_key} ({i.provider_type} / {i.bucket})</option>
                    ))}
                  </select></label>
                </div>
                <div className="grid two">
                  <label>保留日备份数<input name="retention_daily_count" type="number" defaultValue={String(d.policy?.retention_daily_count ?? 30)} min={1} required /></label>
                  <label>保留周备份数<input name="retention_weekly_count" type="number" defaultValue={String(d.policy?.retention_weekly_count ?? 12)} min={0} required /></label>
                </div>
                <div className="grid two">
                  <label>RPO 目标（秒）<input name="target_rpo_seconds" type="number" defaultValue={String(d.policy?.target_rpo_seconds ?? 86400)} min={60} required /></label>
                  <label>RTO 目标（秒）<input name="target_rto_seconds" type="number" defaultValue={String(d.policy?.target_rto_seconds ?? 14400)} min={60} required /></label>
                </div>
                <div className="grid two">
                  <label>独立密钥版本（禁止明文入日志）<input name="encryption_key_version" defaultValue={d.policy?.encryption_key_version ?? "kms-v1"} required /></label>
                  <div>
                    <span className="muted">物理 WAL / PITR 实测状态（只读，须经 PITR 演练核验）</span>
                    <div><Tag tone={d.policy?.pitr_verified ? "green" : "gray"}>{d.policy?.pitr_verified ? "已验证 (PITR Verified)" : "未验证 (Not Verified)"}</Tag></div>
                  </div>
                </div>
              </Form>
            </Panel>

            <Panel title="受控备份生成与 10 类防复活墓碑水位（§68.3）">
              <Form
                label="立即执行带无密钥清单与水位校验的逻辑备份"
                run={async (f) => {
                  setErr(undefined);
                  await request("/staff/admin/backups/runs", "POST", {
                    trigger_kind: text(f, "trigger_kind") || "manual",
                    missing_objects_count: Number(text(f, "missing_objects_count") || 0),
                  });
                  setNotice("已生成不可变备份清单与校验批次。");
                  overview.reload();
                }}
              >
                <div className="grid two">
                  <label>触发类型<select name="trigger_kind" defaultValue="manual">
                    <option value="manual">运维手动备份</option>
                    <option value="pre_migration">迁移前备份</option>
                    <option value="pre_release">发布前备份</option>
                  </select></label>
                  <label>缺失对象预检数（大于0自动失败）<input name="missing_objects_count" type="number" defaultValue="0" min={0} required /></label>
                </div>
              </Form>

              <Table
                headers={["失效防复活墓碑类型", "累计条目数", "最近重放校验"]}
                rows={(d.tombstone_counts ?? []).map((t: Row) => [
                  TOMBSTONE_KIND_ZH[t.entity_type] ?? t.entity_type,
                  t.cnt,
                  t.last_replayed_at ? stamp(t.last_replayed_at) : "待随下次隔离恢复重放",
                ])}
                empty="当前尚无撤销墓碑记录。"
              />
            </Panel>
          </div>

          <Panel title="备份清单批次与隔离恢复演练（§68.4）">
            {!(d.backup_runs ?? []).length && <Empty>暂无备份批次记录。</Empty>}
            {(d.backup_runs ?? []).map((b: Row) => (
              <details className="card" key={b.id}>
                <summary>
                  <span className="code">{b.run_code}</span> · <Tag tone={BACKUP_STATUS_TONE(b.status)}>{b.status}</Tag> · 独立副本 {b.independent_copy_verified ? "已核验" : "未独立配置"} · 迁移 #{b.migrations_count} · {stamp(b.created_at)}
                </summary>
                <Table
                  headers={["Manifest SHA-256", "Dump SHA-256", "对象清单 / 缺失", "Git SHA / 迁移版本", "错误摘要"]}
                  rows={[[
                    <span key="ms" className="code">{(b.manifest_sha256 ?? "—").slice(0, 16)}…</span>,
                    <span key="ds" className="code">{(b.db_dump_sha256 ?? "—").slice(0, 16)}…</span>,
                    `${b.object_manifest_count} / ${b.missing_objects_count}`,
                    `${(b.git_sha ?? "—").slice(0, 8)} · ${b.latest_migration ?? "—"}`,
                    b.error_code ? `${b.error_code}: ${b.error_summary ?? ""}` : "—",
                  ]]}
                />
                {b.status !== "failed" && b.status !== "expired" && (
                  <Form
                    label="在干净隔离库执行防复活与 7 域水位恢复核验（禁外发副作用）"
                    run={async (f) => {
                      await request(`/staff/admin/backups/runs/${b.id}/verify-restore`, "POST", {
                        environment_kind: text(f, "environment_kind") || "isolated_empty_db",
                        target_db_fingerprint: text(f, "target_db_fingerprint"),
                        outbound_side_effects_disabled: f.get("outbound_side_effects_disabled") === "on",
                        ...(text(f, "observed_dump_sha256").trim()
                          ? { observed_dump_sha256: text(f, "observed_dump_sha256").trim() }
                          : {}),
                        ...(text(f, "observed_manifest_sha256").trim()
                          ? { observed_manifest_sha256: text(f, "observed_manifest_sha256").trim() }
                          : {}),
                        ...(text(f, "restore_command_ref").trim()
                          ? { restore_command_ref: text(f, "restore_command_ref").trim() }
                          : {}),
                      });
                      setNotice(`备份 ${b.run_code} 已完成干净隔离恢复、防复活校验与 RPO/RTO 实测。`);
                      overview.reload();
                    }}
                  >
                    <div className="grid two">
                      <label>隔离目标库指纹（不可与当前库相同）<input name="target_db_fingerprint" defaultValue="qcw_dr_isolated_verify" required /></label>
                      <label>演练环境类型<select name="environment_kind" defaultValue="isolated_empty_db">
                        <option value="isolated_empty_db">isolated_empty_db（空库全量恢复）</option>
                        <option value="staging_clone">staging_clone（预发布隔离克隆）</option>
                        <option value="dr_rehearsal">dr_rehearsal（灾备重演）</option>
                      </select></label>
                    </div>
                    <div className="grid two">
                      <label>实测 Dump SHA-256（正式环境必填，不匹配立即拒收）<input name="observed_dump_sha256" placeholder="粘贴64位 Dump SHA-256" /></label>
                      <label>实测 Manifest SHA-256（正式环境必填）<input name="observed_manifest_sha256" placeholder="粘贴64位 Manifest SHA-256" /></label>
                    </div>
                    <div className="grid two">
                      <label>隔离演练命令/工单引用（正式环境必填）<input name="restore_command_ref" placeholder="例如 scripts/verify-backup-restore-e2e.mjs#run-01" /></label>
                      <label><input type="checkbox" name="outbound_side_effects_disabled" defaultChecked /> 确认隔离环境已禁用真实支付、邮件与物流外发</label>
                    </div>
                  </Form>
                )}
              </details>
            ))}
          </Panel>

          <Panel title="受控生产恢复双人审批与 Runbook 门禁（§68.5 · 禁止无审批一键覆盖生产）">
            <div className="ops-columns">
              <div>
                <Form
                  label="发起正式恢复审批申请（仅已通过隔离验证的备份可申请）"
                  run={async (f) => {
                    await request("/staff/admin/backups/restore-approvals", "POST", {
                      backup_run_id: text(f, "backup_run_id"),
                      restore_verification_run_id: text(f, "restore_verification_run_id"),
                      target_environment: text(f, "target_environment"),
                      maintenance_mode_confirmed: f.get("maintenance_mode_confirmed") === "on",
                      rollback_plan: text(f, "rollback_plan"),
                      external_watermark_plan: text(f, "external_watermark_plan"),
                    });
                    setNotice("已提交正式恢复审批申请，等待第二名超级管理员复核签发 Runbook。");
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label>已验证备份 ID<input name="backup_run_id" required /></label>
                    <label>隔离恢复验证单 ID<input name="restore_verification_run_id" required /></label>
                  </div>
                  <div className="grid two">
                    <label>目标受控环境<input name="target_environment" defaultValue="staging-cutover-candidate" required /></label>
                    <label><input type="checkbox" name="maintenance_mode_confirmed" defaultChecked /> 确认先启用维护只读与 Worker 排空</label>
                  </div>
                  <label>回退预案与责任人<textarea name="rollback_plan" rows={2} required minLength={8} /></label>
                  <label>Stripe / 快递100 / Postmark 外部水位对账计划<textarea name="external_watermark_plan" rows={2} required minLength={8} /></label>
                </Form>
              </div>
              <div>
                <Table
                  headers={["审批单 / 环境", "状态", "发起人 / 审批人", "操作"]}
                  rows={(d.production_restore_approvals ?? []).map((a: Row) => [
                    <span><span className="code">{a.id.slice(0, 8)}</span> · {a.target_environment}</span>,
                    <Tag tone={BACKUP_STATUS_TONE(a.status)}>{a.status}</Tag>,
                    <span className="code">{a.requested_by?.slice(0, 8)} → {a.approved_by?.slice(0, 8) ?? "待第二超管"}</span>,
                    a.status === "pending_approval" ? (
                      <div className="actions">
                        <button
                          type="button"
                          className="button sm"
                          onClick={async () => {
                            setErr(undefined);
                            try {
                              await request(`/staff/admin/backups/restore-approvals/${a.id}/decide`, "POST", {
                                decision: "approved_for_ops_runbook",
                              });
                              setNotice("已签发正式 OPS Runbook 批准。");
                              overview.reload();
                            } catch (e) {
                              setErr(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          双人批准 Runbook
                        </button>
                        <button
                          type="button"
                          className="button sm"
                          onClick={async () => {
                            setErr(undefined);
                            try {
                              await request(`/staff/admin/backups/restore-approvals/${a.id}/decide`, "POST", {
                                decision: "rejected",
                                reason: "Rejected during secondary super_admin review",
                              });
                              setNotice("已驳回该正式恢复审批申请。");
                              overview.reload();
                            } catch (e) {
                              setErr(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          驳回申请
                        </button>
                      </div>
                    ) : a.status === "approved_for_ops_runbook" && (a.ops_runbook_steps ?? []).length > 0 ? (
                      <details>
                        <summary>查看 5 步 OPS 执行手册 (Runbook)</summary>
                        <ol>
                          {(a.ops_runbook_steps ?? []).map((step: string, idx: number) => (
                            <li key={idx}>{step}</li>
                          ))}
                        </ol>
                      </details>
                    ) : (
                      a.rejection_reason ?? "—"
                    ),
                  ])}
                  empty="暂无正式恢复审批单。"
                />
              </div>
            </div>
          </Panel>
        </>
      )}
    </>
  );
}
