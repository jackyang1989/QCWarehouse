"use client";

import Link from "next/link";
import { useState } from "react";
import { Empty, ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import { useLocale } from "./locale-context";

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
  return <BackupOverviewPanel overview={useLoad("/staff/admin/backups/overview")} />;
}

export function BackupOverviewPanel({ overview }: { overview: ReturnType<typeof useLoad> }) {
  const { locale } = useLocale();
  const copy = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  // The shared read hook may retain a response after an interruption, denial,
  // or while refreshing. Never treat cached recovery approvals as current.
  const unavailable = Boolean(overview.error || overview.denied || overview.interrupted);
  const d = !unavailable && !overview.refreshing ? overview.data : undefined;
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const objective = d?.recovery_objective;
  const receipts: Row[] = d?.reviewed_recovery_receipts ?? [];

  return (
    <>
      <div className="page-head">
        <h1>{copy("系统备份与恢复", "System backup and recovery")}</h1>
        <p className="muted">
          核对最近一次可恢复的快照、独立存储和撤销记录。隔离恢复通过不代表已恢复生产；生产恢复仍需两名不同的超级管理员审批。
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="button sm" href="/admin/operations">前往 Worker 运行池与系统健康 (PAGE-M15) →</Link>
        </div>
      </div>

      {unavailable && <>
        <ErrorBlock error={overview.denied
          ? copy("当前无权读取备份及恢复证据。", "You cannot access the current backup and recovery evidence.")
          : copy("无法读取当前备份及恢复证据，旧审批和运行手册已隐藏。", "Current backup and recovery evidence is unavailable. Previous approvals and runbooks are hidden.")} />
        <button type="button" className="button" disabled={overview.refreshing} onClick={overview.reload}>
          {copy("重新读取备份状态", "Reload backup status")}
        </button>
      </>}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !unavailable && <p role="status">{copy("正在读取当前备份策略与恢复验证记录…", "Loading current backup policy and recovery verification…")}</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label="备份与防复活真实态势">
            <div className="metric">
              <span>最近一次备份</span>
              <strong><Tag tone={BACKUP_STATUS_TONE(d.honest_status)}>{d.honest_status}</Tag></strong>
              <small>须核验独立副本、隔离恢复及时效目标</small>
            </div>
            <div className="metric">
              <span>独立存储目标</span>
              <strong><Tag tone={d.independent_storage_copies?.distinct_backup_target_configured === true && d.honest_status === "verified" ? "green" : "yellow"}>
                {d.independent_storage_copies?.distinct_backup_target_configured !== true
                  ? copy("尚未配置独立目标", "Independent target not configured")
                  : d.honest_status === "verified" ? copy("当前副本已验证", "Current copy verified")
                  : copy("已配置，恢复能力待核", "Configured; recoverability not verified")}
              </Tag></strong>
              <small>{copy("独立存储桶配置不代替异地可恢复性验证", "A separate bucket does not prove off-site recoverability.")}</small>
            </div>
            <div className="metric">
              <span>备份批次 / 隔离演练</span>
              <strong>{(d.backup_runs ?? []).length} / {(d.restore_verification_runs ?? []).length}</strong>
              <small>各显示最近 30 条记录</small>
            </div>
            <div className="metric">
              <span>防复活墓碑类型覆盖</span>
              <strong>{(d.tombstone_counts ?? []).length} / 10</strong>
              <small>恢复后自动重放校验防僵尸复活</small>
            </div>
          </div>

          <Panel title="最近可恢复快照与目标">
            {objective ? (
              <>
                <p><strong>{objective.run_code}</strong> · 快照时间 {stamp(objective.archived_at)} ·
                  {objective.reviewed ? "已由管理员复核" : "待管理员复核"} ·
                  <Tag tone={objective.meets_target ? "green" : "red"}>{objective.meets_target ? "该快照符合目标" : "超出目标或存储目标已更换"}</Tag>
                </p>
                <Table headers={["指标", "实测", "当前上限"]} rows={[
                  ["距快照时间", `${objective.age_seconds} 秒`, `${objective.target_rpo_seconds} 秒`],
                  ["恢复点间隔 (RPO)", `${objective.measured_rpo_seconds} 秒`, `${objective.target_rpo_seconds} 秒`],
                  ["恢复耗时 (RTO)", `${objective.measured_rto_ms} 毫秒`, `${objective.target_rto_seconds} 秒`],
                ]} />
              </>
            ) : <Empty>尚无通过独立副本回读和隔离恢复的记录，RPO / RTO 未验证。</Empty>}
            <p className="muted">计划采用 {d.policy?.timezone} 时区。保存策略不会自动安装执行器；仅当受控任务按时运行并校验成功，才会出现恢复凭证。保留窗口之外的副本须另行复核，不会自动删除。</p>
          </Panel>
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
                      timezone: text(f, "timezone"),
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
                  <label>执行时区<input name="timezone" defaultValue={d.policy?.timezone ?? "Asia/Shanghai"} required /></label>
                </div>
                <div>
                  <label>独立备份存储实例<select name="backup_target_instance_id" defaultValue={d.policy?.backup_target_instance_id ?? ""}>
                    <option value="">暂未配置独立备份桶（unconfigured）</option>
                    {(d.independent_storage_copies?.instances ?? []).filter((i: Row) => i.storage_role === "independent_backup" && i.visibility_scope === "private_evidence" && i.lifecycle_state === "active").map((i: Row) => (
                      <option key={i.id} value={i.id}>{i.instance_key} ({i.environment} / {i.bucket}){i.allow_reads && i.allow_new_writes ? "" : " · 当前不可读写"}</option>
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

            <Panel title="备份登记与防复活墓碑水位（§68.3）">
              <Form
                label="登记待核验备份"
                run={async (f) => {
                  setErr(undefined);
                  await request("/staff/admin/backups/runs", "POST", {
                    trigger_kind: text(f, "trigger_kind") || "manual",
                  });
                  setNotice("备份已登记。等待受控运维执行器验证独立副本与隔离恢复。");
                  overview.reload();
                }}
              >
                <div className="grid two">
                  <label>触发类型<select name="trigger_kind" defaultValue="manual">
                    <option value="manual">运维手动备份</option>
                    <option value="pre_migration">迁移前备份</option>
                    <option value="pre_release">发布前备份</option>
                  </select></label>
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
                  <span className="code">{b.run_code}</span> · <Tag tone={BACKUP_STATUS_TONE(b.status)}>{b.status}</Tag> · 独立副本 {b.independent_copy_verified ? "已核验" : "待核验"} · 迁移 #{b.migrations_count} · {stamp(b.created_at)}
                </summary>
                <p>
                  {b.schedule_slot ? `计划时段 ${b.schedule_slot.replace("T", " ")}` : "运维登记"}
                  {b.execution_format && " · 加密归档流程"}
                  {b.keep_daily && " · 日备份保留"}
                  {b.keep_weekly && " · 周备份保留"}
                  {b.retention_disposition === "review_before_expiry" && " · 超出保留窗口，待人工复核"}
                </p>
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
                {b.status === "queued" && (
                  <p>请在隔离运维执行器验证此批次。批次 ID <code>{b.id}</code></p>
                )}
                {b.independent_copy_verified && !b.eligible_for_review && <p>历史演练已通过，但当前目标或时效条件未满足；不能凭此批次签收或申请恢复。</p>}
                {b.eligible_for_review && !receipts.some(r => r.backup_run_id === b.id) && (
                  <Form
                    label="签收已验证的隔离恢复证据"
                    run={async () => {
                      await request(`/staff/admin/backups/runs/${b.id}/verify-restore`, "POST", {});
                      setNotice(`备份 ${b.run_code} 的隔离恢复证据已签收。`);
                      overview.reload();
                    }}
                  >{null}</Form>
                )}
              </details>
            ))}
          </Panel>

          <Panel title="受控生产恢复双人审批与 Runbook 门禁（§68.5 · 禁止无审批一键覆盖生产）">
            <div className="ops-columns">
              <div>
                {receipts.length === 0 ? <Empty>尚无已复核的隔离恢复凭证。请先在上方核对备份批次并签收受控演练结果。</Empty> : <Form
                  label="发起正式恢复审批申请（仅已通过隔离验证的备份可申请）"
                  run={async (f) => {
                    const receipt = receipts.find(item => item.id === text(f, "restore_verification_run_id"));
                    if (!receipt) throw new Error("请重新选择已复核的备份。");
                    await request("/staff/admin/backups/restore-approvals", "POST", {
                      backup_run_id: receipt.backup_run_id,
                      restore_verification_run_id: receipt.id,
                      target_environment: text(f, "target_environment"),
                      maintenance_mode_confirmed: f.get("maintenance_mode_confirmed") === "on",
                      rollback_plan: text(f, "rollback_plan"),
                      external_watermark_plan: text(f, "external_watermark_plan"),
                    });
                    setNotice("已提交正式恢复审批申请，等待第二名超级管理员复核签发 Runbook。");
                    overview.reload();
                  }}
                >
                  <label>已复核的备份和恢复凭证
                    <select name="restore_verification_run_id" defaultValue="" required>
                      <option value="" disabled>请选择恢复点</option>
                      {receipts.map(r => <option key={r.id} value={r.id}>{stamp(r.archived_at)} · {r.backup_code} · {r.run_code}</option>)}
                    </select>
                  </label>
                  <div className="grid two">
                    <label>目标受控环境<input name="target_environment" defaultValue="staging-cutover-candidate" required /></label>
                    <label><input type="checkbox" name="maintenance_mode_confirmed" required /> 我已核实维护只读已启用且 Worker 已排空</label>
                  </div>
                  <label>回退预案与责任人<textarea name="rollback_plan" rows={2} required minLength={8} /></label>
                  <label>Stripe / 快递100 / Postmark 外部水位对账计划<textarea name="external_watermark_plan" rows={2} required minLength={8} /></label>
                </Form>}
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
                        {a.evidence_verified === true ? <button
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
                          {copy("双人批准 Runbook", "Approve recovery runbook")}
                        </button> : <span className="notice" role="status">
                          {copy("当前恢复凭证未核验，不可批准。", "The recovery evidence is not currently verified. Approval is unavailable.")}
                        </span>}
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
                    ) : a.status === "approved_for_ops_runbook" && a.evidence_verified === true && (a.ops_runbook_steps ?? []).length > 0 ? (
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
