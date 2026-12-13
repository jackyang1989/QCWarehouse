"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Empty, ErrorBlock, Form, Panel, request, RequestError, Table, Tag, text, useLoad, useWorkspaceStamp, type Row } from "./ui";
import { useLocale } from "./locale-context";

const TOMBSTONE_KIND: Record<string, [string, string]> = {
  device_revocation: ["离职/撤销设备禁连", "Device revocation"],
  staff_session_revocation: ["员工全端会话撤销", "Staff session revocation"],
  report_share_revocation: ["失效报告分享拦截", "Report sharing revocation"],
  media_controlled_delete: ["受控删除媒体禁复活", "Controlled media deletion"],
  customer_account_closure: ["已关户客户登录冻结", "Closed customer account"],
  customer_session_revocation: ["客户安全会话撤销", "Customer session revocation"],
  payment_link_revocation: ["已作废/退款免登录链接", "Payment link revocation"],
  whatsapp_consent_revocation: ["WhatsApp 撤回授权抑制", "WhatsApp consent revocation"],
  ai_cache_purge: ["租户 AI 缓存与队列清理", "Tenant AI cache and queue removal"],
  privacy_deidentification: ["隐私去标识字段与收件码停用", "Privacy de-identification"],
};

const BACKUP_STATUS: Record<string, [string, string]> = {
  verified: ["已验证", "Verified"], restore_verified: ["隔离恢复已验证", "Isolated recovery verified"],
  passed: ["通过", "Passed"], approved_for_ops_runbook: ["运行手册已批准", "Runbook approved"],
  awaiting_restore_drill: ["待隔离恢复演练", "Awaiting an isolated drill"], integrity_verified: ["完整性已验证", "Integrity verified"],
  pending_approval: ["待审批", "Pending approval"], degraded: ["异常", "Degraded"], failed: ["失败", "Failed"],
  rejected: ["已驳回", "Rejected"], historical_unverified: ["历史记录，当前未验证", "Historical; not currently verified"],
  queued: ["已登记待执行", "Queued"], running: ["执行中", "Running"],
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

export async function settleBackupOverviewWrite(write: () => Promise<unknown>, reload: () => void, keepFieldErrors = true) {
  try {
    await write();
    reload();
    return { ok: true } as const;
  } catch (error) {
    // A local/field validation failure did not change eligibility; preserve
    // the operator's entered form. Access, conflict and transport failures
    // must discard the previous action flags immediately.
    if (error instanceof RequestError && (error.status !== 422 || !keepFieldErrors)) reload();
    return { ok: false, error: error instanceof Error ? error.message : String(error) } as const;
  }
}

export function BackupOverviewPanel({ overview }: { overview: ReturnType<typeof useLoad> }) {
  const { locale } = useLocale();
  const copy = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const stamp = useWorkspaceStamp();
  const statusText = (code?: string) => {
    const label = BACKUP_STATUS[code ?? ""];
    return label ? copy(...label) : copy("状态未确认", "Status not confirmed");
  };
  const verificationInterrupted = (b: Row) => b.status === "queued" && b.error_code === "BACKUP_VERIFICATION_INTERRUPTED";
  const runStatus = (b: Row) => {
    if (verificationInterrupted(b)) return copy("隔离验证中断，尚未核验", "Isolated verification interrupted; not verified");
    if (b.status === "failed" && b.error_code === "BACKUP_CAPTURE_INTERRUPTED") return copy("归档中断", "Capture interrupted");
    if (b.status !== "queued" || !b.execution_format) return statusText(b.status);
    return b.manifest_sha256
      ? copy("已上传，待隔离验证", "Upload recorded; isolated verification pending")
      : copy("已领取，归档未确认", "Claimed; archive not confirmed");
  };
  const seconds = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? `${value} ${copy("秒", "s")}` : "—";
  const millis = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? `${value} ${copy("毫秒", "ms")}` : "—";
  // The shared read hook may retain a response after an interruption, denial,
  // or while refreshing. Never treat cached recovery approvals as current.
  const unavailable = Boolean(overview.error || overview.denied || overview.interrupted);
  const d = !unavailable && !overview.refreshing ? overview.data : undefined;
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const [writing, setWriting] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    if (unavailable) { setNotice(undefined); setErr(undefined); }
  }, [unavailable]);
  const perform = async (write: () => Promise<unknown>, success: string, keepFieldErrors = true) => {
    if (!d || inFlight.current) return;
    inFlight.current = true;
    setWriting(true);
    setNotice(undefined);
    setErr(undefined);
    try {
      const result = await settleBackupOverviewWrite(write, overview.reload, keepFieldErrors);
      if (result.ok) setNotice(success);
      else setErr(result.error);
    } finally {
      inFlight.current = false;
      setWriting(false);
    }
  };
  const latest = d?.backup_runs?.[0];
  const objective = d?.recovery_objective;
  const receipts: Row[] = d?.reviewed_recovery_receipts ?? [];

  return (
    <div className="m28-backup">
      <div className="page-head">
        <h1>{copy("系统备份与恢复", "System backup and recovery")}</h1>
        <p className="muted">
          {copy("核对最近一次可恢复的快照、独立存储和撤销记录。隔离恢复通过不代表已恢复生产；生产恢复仍需两名不同的超级管理员审批。", "Review the latest recoverable snapshot, separate storage, and revocations. A successful isolated drill does not restore production. Two different super administrators must authorize production recovery.")}
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="button sm" href="/admin/operations">{copy("前往 Worker 运行池与系统健康 (PAGE-M15) →", "Open worker pools and system health (PAGE-M15) →")}</Link>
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
      {d && err && <ErrorBlock error={err} />}
      {d && notice && <p className="notice" role="status">{notice}</p>}
      {!d && !unavailable && <p role="status">{copy("正在读取当前备份策略与恢复验证记录…", "Loading current backup policy and recovery verification…")}</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label={copy("备份与防复活真实态势", "Backup and revocation recovery status")}>
            <div className="metric">
              <span>{copy("最近一次备份", "Latest backup")}</span>
              <strong><Tag tone={BACKUP_STATUS_TONE(d.honest_status)}>{
                d.honest_status === "awaiting_restore_drill" && latest?.status === "queued" && (latest.execution_format || verificationInterrupted(latest))
                  ? runStatus(latest) : statusText(d.honest_status)
              }</Tag></strong>
              <small>{copy("须核验独立副本、隔离恢复及时效目标", "Requires proof of a separate copy, isolated recovery, and recovery targets")}</small>
            </div>
            <div className="metric">
              <span>{copy("独立存储目标", "Separate storage target")}</span>
              <strong><Tag tone={d.independent_storage_copies?.distinct_backup_target_configured === true && d.honest_status === "verified" ? "green" : "yellow"}>
                {d.independent_storage_copies?.distinct_backup_target_configured !== true
                  ? copy("尚未配置独立目标", "Independent target not configured")
                  : d.honest_status === "verified" ? copy("当前副本已验证", "Current copy verified")
                  : copy("已配置，恢复能力待核", "Configured; recoverability not verified")}
              </Tag></strong>
              <small>{copy("独立存储桶配置不代替异地可恢复性验证", "A separate bucket does not prove off-site recoverability.")}</small>
            </div>
            <div className="metric">
              <span>{copy("备份批次 / 隔离演练", "Backup runs / isolated drills")}</span>
              <strong>{(d.backup_runs ?? []).length} / {(d.restore_verification_runs ?? []).length}</strong>
              <small>{copy("各显示最近 30 条记录", "Shows the latest 30 of each")}</small>
            </div>
            <div className="metric">
              <span>{copy("防复活墓碑类型覆盖", "Revocation record coverage")}</span>
              <strong>{(d.tombstone_counts ?? []).length} / 10</strong>
              <small>{copy("恢复后自动重放校验防僵尸复活", "Revocations are checked after replay to prevent restoration of revoked access")}</small>
            </div>
          </div>

          <Panel title={copy("最近可恢复快照与目标", "Latest recoverable snapshot and targets")}>
            {objective ? (
              <>
                <p><strong>{objective.run_code}</strong> · {copy("快照时间", "Snapshot time")} {stamp(objective.archived_at)} ·
                  {objective.reviewed ? copy("已由管理员复核", "Reviewed by an administrator") : copy("待管理员复核", "Awaiting administrator review")} ·
                  <Tag tone={objective.meets_target ? "green" : "red"}>{objective.meets_target ? copy("该快照符合目标", "This snapshot meets the targets") : copy("超出目标或存储目标已更换", "Targets not met or storage target changed")}</Tag>
                </p>
                <Table headers={[copy("指标", "Measure"), copy("实测", "Measured"), copy("当前上限", "Current limit")]} rows={[
                  [copy("距快照时间", "Snapshot age"), seconds(objective.age_seconds), seconds(objective.target_rpo_seconds)],
                  [copy("恢复点间隔 (RPO)", "Recovery point interval (RPO)"), seconds(objective.measured_rpo_seconds), seconds(objective.target_rpo_seconds)],
                  [copy("恢复耗时 (RTO)", "Recovery time (RTO)"), millis(objective.measured_rto_ms), seconds(objective.target_rto_seconds)],
                ]} />
              </>
            ) : <Empty>{copy("尚无通过独立副本回读和隔离恢复的记录，RPO / RTO 未验证。", "No separate-copy readback and isolated recovery have passed. RPO and RTO are not verified.")}</Empty>}
            <p className="muted">{copy("计划时区：", "Schedule time zone: ")}{d.policy?.timezone ?? "—"} · {copy("保存策略不会安装执行器。受控任务必须实际运行且校验成功才会生成恢复凭证。超出保留期的副本不会自动删除。", "Saving the policy does not install a runner. Recovery evidence is available only after a controlled run and verified checks. Copies outside the retention window are not deleted automatically.")}</p>
          </Panel>
          <div className="ops-columns">
            <Panel title={copy("自动备份策略与独立副本目标（§68.2）", "Scheduled backup policy and separate-copy target (§68.2)")}>
              <Form
                label={copy("更新备份策略（需要 MFA）", "Update backup policy (MFA required)")}
                disabled={writing}
                run={async (f) => perform(async () => {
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
                }, copy("备份策略已更新。", "Backup policy updated."))}
              >
                <div className="grid two">
                  <label><input type="checkbox" name="enabled" defaultChecked={Boolean(d.policy?.enabled ?? true)} /> {copy("启用定期备份", "Enable scheduled backups")}</label>
                  <label>{copy("数据库模式", "Database mode")}<select name="db_backup_mode" defaultValue={d.policy?.db_backup_mode ?? "logical_pg_dump"}>
                    <option value="logical_pg_dump">{copy("logical_pg_dump（逻辑全量转储）", "Full logical dump (logical_pg_dump)")}</option>
                    <option value="physical_wal_pitr">{copy("physical_wal_pitr（物理 WAL/PITR）", "Physical WAL and point-in-time recovery (physical_wal_pitr)")}</option>
                  </select></label>
                </div>
                <div className="grid two">
                  <label>{copy("调度 Cron", "Cron schedule")}<input name="schedule_cron" defaultValue={d.policy?.schedule_cron ?? "0 3 * * *"} required /></label>
                  <label>{copy("执行时区", "Schedule time zone")}<input name="timezone" defaultValue={d.policy?.timezone ?? "Asia/Shanghai"} required /></label>
                </div>
                <div>
                  <label>{copy("独立备份存储实例", "Separate backup storage instance")}<select name="backup_target_instance_id" defaultValue={d.policy?.backup_target_instance_id ?? ""}>
                    <option value="">{copy("暂未配置独立备份桶（unconfigured）", "No separate backup bucket configured")}</option>
                    {(d.independent_storage_copies?.instances ?? []).filter((i: Row) => i.storage_role === "independent_backup" && i.visibility_scope === "private_evidence" && i.lifecycle_state === "active").map((i: Row) => (
                      <option key={i.id} value={i.id}>{i.instance_key} ({i.environment} / {i.bucket}){i.allow_reads && i.allow_new_writes ? "" : copy(" · 当前不可读写", " · Read or write access unavailable")}</option>
                    ))}
                  </select></label>
                </div>
                <div className="grid two">
                  <label>{copy("保留日备份数", "Daily backups to retain")}<input name="retention_daily_count" type="number" defaultValue={String(d.policy?.retention_daily_count ?? 30)} min={1} required /></label>
                  <label>{copy("保留周备份数", "Weekly backups to retain")}<input name="retention_weekly_count" type="number" defaultValue={String(d.policy?.retention_weekly_count ?? 12)} min={0} required /></label>
                </div>
                <div className="grid two">
                  <label>{copy("RPO 目标（秒）", "RPO target (seconds)")}<input name="target_rpo_seconds" type="number" defaultValue={String(d.policy?.target_rpo_seconds ?? 86400)} min={60} required /></label>
                  <label>{copy("RTO 目标（秒）", "RTO target (seconds)")}<input name="target_rto_seconds" type="number" defaultValue={String(d.policy?.target_rto_seconds ?? 14400)} min={60} required /></label>
                </div>
                <div className="grid two">
                  <label>{copy("独立密钥版本（禁止明文入日志）", "Separate key version (do not log plaintext)")}<input name="encryption_key_version" defaultValue={d.policy?.encryption_key_version ?? "kms-v1"} required /></label>
                  <div>
                    <span className="muted">{copy("物理 WAL / PITR 实测状态（只读，须经 PITR 演练核验）", "Physical WAL / PITR verification (read-only; requires a verified drill)")}</span>
                    <div><Tag tone={d.policy?.pitr_verified ? "green" : "gray"}>{d.policy?.pitr_verified ? copy("PITR 已验证", "PITR verified") : copy("PITR 未验证", "PITR not verified")}</Tag></div>
                  </div>
                </div>
              </Form>
            </Panel>

            <Panel title={copy("备份登记与防复活墓碑水位（§68.3）", "Backup registration and revocation replay watermarks (§68.3)")}>
              <Form
                label={copy("登记待核验备份", "Register a backup pending verification")}
                disabled={writing}
                run={async (f) => perform(async () => {
                  await request("/staff/admin/backups/runs", "POST", {
                    trigger_kind: text(f, "trigger_kind") || "manual",
                  });
                }, copy("备份已登记。等待受控运维执行器验证独立副本与隔离恢复。", "Backup registered. The separate copy and isolated recovery still require verification."), false)}
              >
                <div className="grid two">
                  <label>{copy("触发类型", "Trigger")}<select name="trigger_kind" defaultValue="manual">
                    <option value="manual">{copy("运维手动备份", "Manual backup")}</option>
                    <option value="pre_migration">{copy("迁移前备份", "Pre-migration backup")}</option>
                    <option value="pre_release">{copy("发布前备份", "Pre-release backup")}</option>
                  </select></label>
                </div>
              </Form>

              <Table
                headers={[copy("失效防复活墓碑类型", "Revocation type"), copy("累计条目数", "Records"), copy("最近重放校验", "Last verified replay")]}
                rows={(d.tombstone_counts ?? []).map((t: Row) => [
                  TOMBSTONE_KIND[t.entity_type] ? copy(...TOMBSTONE_KIND[t.entity_type]) : t.entity_type,
                  t.cnt,
                  t.last_replayed_at ? stamp(t.last_replayed_at) : copy("待随下次隔离恢复重放", "Awaiting replay in the next isolated recovery"),
                ])}
                empty={copy("当前尚无撤销墓碑记录。", "No revocation records yet.")}
              />
            </Panel>
          </div>

          <Panel title={copy("备份清单批次与隔离恢复演练（§68.4）", "Backup manifests and isolated recovery drills (§68.4)")}>
            {!(d.backup_runs ?? []).length && <Empty>{copy("暂无备份批次记录。", "No backup runs yet.")}</Empty>}
            {(d.backup_runs ?? []).map((b: Row) => (
              <details className="card" key={b.id}>
                <summary>
                  <span className="m28-run-summary">
                    <strong className="code">{b.run_code}</strong>
                    <Tag tone={BACKUP_STATUS_TONE(b.status)}>{runStatus(b)}</Tag>
                    <span>{copy("独立副本", "Separate copy")} {b.independent_copy_verified ? copy("已核验", "verified") : copy("待核验", "not verified")}</span>
                    <span>{copy("迁移数", "Migrations")} {b.migrations_count ?? "—"}</span>
                    <span>{stamp(b.created_at)}</span>
                  </span>
                </summary>
                <p>
                  {b.schedule_slot ? `${copy("计划时段", "Scheduled slot")} ${b.schedule_slot.replace("T", " ")}` : copy("运维登记", "Registered by operations")}
                  {b.execution_format && copy(" · 加密归档流程", " · Encrypted archive workflow")}
                  {b.keep_daily && copy(" · 日备份保留", " · Retained daily copy")}
                  {b.keep_weekly && copy(" · 周备份保留", " · Retained weekly copy")}
                  {b.retention_disposition === "review_before_expiry" && copy(" · 超出保留窗口，待人工复核", " · Outside retention window; review required")}
                </p>
                <Table
                  headers={[copy("清单 SHA-256", "Manifest SHA-256"), copy("转储 SHA-256", "Dump SHA-256"), copy("对象清单 / 缺失", "Listed / missing objects"), copy("Git SHA / 迁移版本", "Git SHA / migration version"), copy("错误摘要", "Error summary")]}
                  rows={[[
                    <span key="ms" className="code">{b.manifest_sha256 ? b.manifest_sha256.slice(0, 16)+"…" : "—"}</span>,
                    <span key="ds" className="code">{b.db_dump_sha256 ? b.db_dump_sha256.slice(0, 16)+"…" : "—"}</span>,
                    `${b.object_manifest_count ?? "—"} / ${b.missing_objects_count ?? "—"}`,
                    `${(b.git_sha ?? "—").slice(0, 8)} · ${b.latest_migration ?? "—"}`,
                    verificationInterrupted(b) ? b.error_code : b.error_code ? `${b.error_code}: ${b.error_summary ?? ""}` : "—",
                  ]]}
                />
                {b.status === "queued" && <p>
                  {verificationInterrupted(b)
                    ? copy("请运维核对密钥、独立存储和隔离环境，按原批次及清单摘要重新验证。不要重新上传或覆盖原路径。", "Have operations check the key, independent storage and isolated environment. Retry verification with the original batch and manifest digest. Do not re-upload or overwrite files.")
                    : !b.execution_format
                      ? copy("在隔离运维执行器验证此批次。", "Verify this batch on the isolated operations runner.")
                      : b.manifest_sha256
                        ? copy("请运维核对清单摘要和隔离验证进度，不要重新上传。", "Have operations check the manifest digest and isolated verification. Do not upload again.")
                        : copy("请运维核对执行进程和可能已写入的副本，不要重跑此批次或覆盖原路径。", "Have operations check the runner and any partial copies. Do not rerun this batch or overwrite its files.")}
                  {" "}{copy("批次 ID：", "Batch ID: ")}<code>{b.id}</code>
                </p>}
                {b.status === "failed" && b.error_code === "BACKUP_CAPTURE_INTERRUPTED" && (
                  <p>{copy("请运维先核查残留副本。如需重新备份，请通过多因素验证后登记新批次，不要复用此批次。", "Have operations check for partial copies. For another backup, register a new batch with MFA. Do not reuse this batch.")}</p>
                )}
                {b.independent_copy_verified && !b.eligible_for_review && <p>{copy("历史演练已通过，但当前目标或时效条件未满足；不能凭此批次签收或申请恢复。", "A historical drill passed, but the current target or freshness requirement is not met. This run cannot be acknowledged or used to request recovery.")}</p>}
                {b.eligible_for_review && !receipts.some(r => r.backup_run_id === b.id) && (
                  <Form
                    label={copy("签收已验证的隔离恢复证据", "Acknowledge verified isolated recovery evidence")}
                    disabled={writing}
                    run={() => perform(() => request(`/staff/admin/backups/runs/${b.id}/verify-restore`, "POST", {}),
                      copy("已签收隔离恢复证据。", "Isolated recovery evidence acknowledged."))}
                  >{null}</Form>
                )}
              </details>
            ))}
          </Panel>

          <Panel title={copy("受控生产恢复双人审批与 Runbook 门禁（§68.5 · 禁止无审批一键覆盖生产）", "Two-person approval and runbook for controlled production recovery (§68.5)")}>
            <div className="ops-columns">
              <div>
                {receipts.length === 0 ? <Empty>{copy("尚无已复核的隔离恢复凭证。请先在上方核对备份批次并签收受控演练结果。", "No reviewed isolated recovery receipts are available. Review a backup and acknowledge its drill evidence above first.")}</Empty> : <Form
                  label={copy("发起正式恢复审批申请（仅已通过隔离验证的备份可申请）", "Request production recovery approval for a verified backup")}
                  disabled={writing}
                  run={async (f) => perform(async () => {
                    const receipt = receipts.find(item => item.id === text(f, "restore_verification_run_id"));
                    if (!receipt) throw new Error(copy("请重新选择已复核的备份。", "Select a reviewed backup again."));
                    await request("/staff/admin/backups/restore-approvals", "POST", {
                      backup_run_id: receipt.backup_run_id,
                      restore_verification_run_id: receipt.id,
                      target_environment: text(f, "target_environment"),
                      maintenance_mode_confirmed: f.get("maintenance_mode_confirmed") === "on",
                      rollback_plan: text(f, "rollback_plan"),
                      external_watermark_plan: text(f, "external_watermark_plan"),
                    });
                  }, copy("已提交正式恢复审批申请，等待第二名超级管理员复核签发 Runbook。", "Production recovery request submitted. A second super administrator must review it before the runbook is issued."))}
                >
                  <label>{copy("已复核的备份和恢复凭证", "Reviewed backup and recovery receipt")}
                    <select name="restore_verification_run_id" defaultValue="" required>
                      <option value="" disabled>{copy("请选择恢复点", "Select a recovery point")}</option>
                      {receipts.map(r => <option key={r.id} value={r.id}>{stamp(r.archived_at)} · {r.backup_code} · {r.run_code}</option>)}
                    </select>
                  </label>
                  <div className="grid two">
                    <label>{copy("目标受控环境", "Controlled target environment")}<input name="target_environment" defaultValue="staging-cutover-candidate" required /></label>
                    <label><input type="checkbox" name="maintenance_mode_confirmed" required /> {copy("我已核实维护只读已启用且 Worker 已排空", "I verified that maintenance read-only mode is enabled and workers have drained")}</label>
                  </div>
                  <label>{copy("回退预案与责任人", "Rollback plan and owner")}<textarea name="rollback_plan" rows={2} required minLength={8} /></label>
                  <label>{copy("Stripe / 快递100 / Postmark 外部水位对账计划", "Stripe / Kuaidi100 / Postmark external watermark reconciliation plan")}<textarea name="external_watermark_plan" rows={2} required minLength={8} /></label>
                </Form>}
              </div>
              <div>
                <Table
                  headers={[copy("审批单 / 环境", "Request / environment"), copy("状态", "Status"), copy("发起人 / 审批人", "Requester / approver"), copy("操作", "Actions")]}
                  rows={(d.production_restore_approvals ?? []).map((a: Row) => [
                    <span><span className="code">{a.id.slice(0, 8)}</span> · {a.target_environment}</span>,
                    <Tag tone={BACKUP_STATUS_TONE(a.status)}>{statusText(a.status)}</Tag>,
                    <span className="code">{a.requested_by?.slice(0, 8)} → {a.approved_by?.slice(0, 8) ?? copy("待第二超管", "Awaiting a second administrator")}</span>,
                    a.status === "pending_approval" ? (
                      <div className="actions">
                        {a.evidence_verified === true ? <button
                          type="button"
                          className="button sm"
                          disabled={writing}
                          onClick={() => void perform(() => request(`/staff/admin/backups/restore-approvals/${a.id}/decide`, "POST", {
                                decision: "approved_for_ops_runbook",
                              }), copy("已签发正式 OPS Runbook 批准。", "Operations runbook approved."))}
                        >
                          {copy("双人批准 Runbook", "Approve recovery runbook")}
                        </button> : <span className="notice" role="status">
                          {copy("当前恢复凭证未核验，不可批准。", "The recovery evidence is not currently verified. Approval is unavailable.")}
                        </span>}
                        <button
                          type="button"
                          className="button sm"
                          disabled={writing}
                          onClick={() => void perform(() => request(`/staff/admin/backups/restore-approvals/${a.id}/decide`, "POST", {
                                decision: "rejected",
                                reason: "Rejected during secondary super_admin review",
                              }), copy("已驳回该正式恢复审批申请。", "Production recovery request rejected."))}
                        >
                          {copy("驳回申请", "Reject request")}
                        </button>
                      </div>
                    ) : a.status === "approved_for_ops_runbook" && a.evidence_verified === true && (a.ops_runbook_steps ?? []).length > 0 ? (
                      <details>
                        <summary>{copy("查看 5 步 OPS 执行手册 (Runbook)", "View the 5-step operations runbook")}</summary>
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
                  empty={copy("暂无正式恢复审批单。", "No production recovery approval requests yet.")}
                />
              </div>
            </div>
          </Panel>
        </>
      )}
    </div>
  );
}
